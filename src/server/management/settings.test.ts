import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { createManagementSettings } from './settings.js';

const owner = { id: 'owner' };
const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO management_owner VALUES (1,'github','github.com','42','binding');
    INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant','owner','identity','github.com','portal','binding','vault-ref');
  `);
  const audit = () => db.prepare<[], { actor: string; action: string }>('SELECT actor,action FROM management_audit ORDER BY id').all();
  return { audit, settings: createManagementSettings(db, 'factory-client') };
}

it('defaults team runs to off with no repositories', () => {
  const { settings } = fixture();
  expect(settings.teamRuns()).toEqual({ mode: 'off', repositories: new Set() });
  expect(settings.read(owner)).toEqual({
    version: 0, repositoryEnabled: true, githubClientId: 'factory-client', teamRuns: 'off', teamRunRepositories: [],
  });
});

it('saves the mode and allowlist and audits the change', () => {
  const { settings, audit } = fixture();
  expect(settings.update(owner, {
    version: 0, repositoryEnabled: true, teamRuns: 'factory_managed', teamRunRepositories: ['900', '12'],
  })).toEqual({
    version: 1, repositoryEnabled: true, githubClientId: 'factory-client',
    teamRuns: 'factory_managed', teamRunRepositories: ['900', '12'],
  });
  expect(settings.teamRuns()).toEqual({ mode: 'factory_managed', repositories: new Set(['900', '12']) });
  settings.update(owner, { version: 1, repositoryEnabled: true, teamRuns: 'all', teamRunRepositories: ['12345678901234567890'] });
  expect(settings.teamRuns()).toEqual({ mode: 'all', repositories: new Set(['12345678901234567890']) });
  expect(audit()).toEqual([
    { actor: 'owner', action: 'REPOSITORY_POLICY_UPDATED' }, { actor: 'owner', action: 'TEAM_RUNS_UPDATED' },
    { actor: 'owner', action: 'REPOSITORY_POLICY_UPDATED' }, { actor: 'owner', action: 'TEAM_RUNS_UPDATED' },
  ]);
});

it('keeps team runs when an update omits them', () => {
  const { settings, audit } = fixture();
  settings.update(owner, { version: 0, repositoryEnabled: true, teamRuns: 'factory_managed', teamRunRepositories: ['42'] });
  expect(settings.update(owner, { version: 1, repositoryEnabled: false })).toMatchObject({
    version: 2, repositoryEnabled: false, teamRuns: 'factory_managed', teamRunRepositories: ['42'],
  });
  settings.update(owner, { version: 2, repositoryEnabled: false, teamRuns: 'all' });
  expect(settings.teamRuns()).toEqual({ mode: 'all', repositories: new Set(['42']) });
  settings.update(owner, { version: 3, repositoryEnabled: false, teamRunRepositories: [] });
  expect(settings.teamRuns()).toEqual({ mode: 'all', repositories: new Set() });
  expect(audit().map(({ action }) => action)).toEqual([
    'REPOSITORY_POLICY_UPDATED', 'TEAM_RUNS_UPDATED', 'REPOSITORY_POLICY_UPDATED',
    'REPOSITORY_POLICY_UPDATED', 'TEAM_RUNS_UPDATED', 'REPOSITORY_POLICY_UPDATED', 'TEAM_RUNS_UPDATED',
  ]);
});

it('rejects a stale version with SETTINGS_CHANGED', () => {
  const { settings, audit } = fixture();
  settings.update(owner, { version: 0, repositoryEnabled: true, teamRuns: 'all', teamRunRepositories: ['7'] });
  expect(() => settings.update(owner, {
    version: 0, repositoryEnabled: true, teamRuns: 'off', teamRunRepositories: [],
  })).toThrow('SETTINGS_CHANGED');
  expect(settings.read(owner)).toMatchObject({ version: 1, teamRuns: 'all', teamRunRepositories: ['7'] });
  expect(audit()).toHaveLength(2);
});
