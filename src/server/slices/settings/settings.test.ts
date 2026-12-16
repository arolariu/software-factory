import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { rescheduleVisualEvidenceHeldRuns } from '../../persistence/run-store.js';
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
  return {
    db,
    audit,
    settings: createManagementSettings(db, 'factory-client', false, {
      onVisualEvidenceDisabled: (at) => rescheduleVisualEvidenceHeldRuns(db, at),
    }),
  };
}

it('defaults team runs to every work mode, visual evidence off, and exposes instance identity', () => {
  const { settings } = fixture();
  expect(settings.teamRuns()).toEqual({ mode: 'all', visualEvidenceEnabled: false, factoryManagedMaxConcurrent: 2 });
  const initial = settings.read(owner);
  expect(initial).toEqual({
    version: 0, repositoryEnabled: true, githubClientId: 'factory-client', teamRuns: 'all', visualEvidenceEnabled: false,
    factoryManagedMaxConcurrent: 2,
    instanceId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    deviceLabel: expect.stringMatching(/\S/),
  });
  expect(settings.read(owner)).toEqual(initial);
});

it('saves the mode and audits the change', () => {
  const { settings, audit } = fixture();
  const { instanceId, deviceLabel } = settings.read(owner);
  expect(settings.update(owner, { version: 0, repositoryEnabled: true, teamRuns: 'factory_managed', factoryManagedMaxConcurrent: 4 })).toEqual({
    version: 1, repositoryEnabled: true, githubClientId: 'factory-client', teamRuns: 'factory_managed', visualEvidenceEnabled: false,
    factoryManagedMaxConcurrent: 4,
    instanceId, deviceLabel,
  });
  expect(settings.teamRuns()).toEqual({ mode: 'factory_managed', visualEvidenceEnabled: false, factoryManagedMaxConcurrent: 4 });
  settings.update(owner, { version: 1, repositoryEnabled: true, teamRuns: 'off' });
  expect(settings.teamRuns()).toEqual({ mode: 'off', visualEvidenceEnabled: false, factoryManagedMaxConcurrent: 4 });
  expect(audit()).toEqual([
    { actor: 'owner', action: 'REPOSITORY_POLICY_UPDATED' }, { actor: 'owner', action: 'TEAM_RUNS_UPDATED' },
    { actor: 'owner', action: 'LOCAL_CONCURRENCY_UPDATED' },
    { actor: 'owner', action: 'REPOSITORY_POLICY_UPDATED' }, { actor: 'owner', action: 'TEAM_RUNS_UPDATED' },
  ]);
});

it('updates deviceLabel, preserves instanceId, records DEVICE_LABEL_UPDATED, and rolls back invalid labels', () => {
  const { settings, audit } = fixture();
  const initial = settings.read(owner);
  const updated = settings.update(owner, { version: 0, repositoryEnabled: true, deviceLabel: 'Work-Desktop' });
  expect(updated).toEqual({
    version: 1, repositoryEnabled: true, githubClientId: 'factory-client', teamRuns: 'all', visualEvidenceEnabled: false,
    factoryManagedMaxConcurrent: 2,
    instanceId: initial.instanceId, deviceLabel: 'Work-Desktop',
  });
  expect(settings.read(owner)).toEqual(updated);
  expect(audit()).toEqual([
    { actor: 'owner', action: 'REPOSITORY_POLICY_UPDATED' },
    { actor: 'owner', action: 'DEVICE_LABEL_UPDATED' },
  ]);

  expect(() => settings.update(owner, { version: 1, repositoryEnabled: false, deviceLabel: '   \x00\n  ' }))
    .toThrow('INVALID_REQUEST');
  expect(settings.read(owner)).toEqual(updated);
  expect(audit()).toHaveLength(2);
});

it('keeps team runs and visual evidence when an update omits them', () => {
  const { settings, audit } = fixture();
  expect(settings.update(owner, { version: 0, repositoryEnabled: false })).toMatchObject({
    version: 1, teamRuns: 'all', visualEvidenceEnabled: false,
  });
  settings.update(owner, { version: 1, repositoryEnabled: false, teamRuns: 'factory_managed', visualEvidenceEnabled: true });
  expect(settings.update(owner, { version: 2, repositoryEnabled: true })).toMatchObject({
    version: 3, repositoryEnabled: true, teamRuns: 'factory_managed', visualEvidenceEnabled: true,
  });
  expect(settings.teamRuns()).toEqual({ mode: 'factory_managed', visualEvidenceEnabled: true, factoryManagedMaxConcurrent: 2 });
  expect(audit().map(({ action }) => action)).toEqual([
    'REPOSITORY_POLICY_UPDATED', 'REPOSITORY_POLICY_UPDATED', 'TEAM_RUNS_UPDATED', 'VISUAL_EVIDENCE_UPDATED',
    'REPOSITORY_POLICY_UPDATED',
  ]);
});

it('toggles visual evidence and immediately reschedules held VISUAL_EVIDENCE_INVALID runs when turned off', () => {
  const { db, settings, audit } = fixture();
  db.exec(`
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo-1','github','github.com','100','org','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn-1','repo-1','owner','identity',1);
    INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
      repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
      parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
      state,attention_code,next_poll_at,created_at,updated_at)
    VALUES
      ('run-visual','owner','conn-1','repo-1','identity',1,'copilot-1','org','repo','100','main','owner','42','1',1,
        'UI','https://github.com/org/repo/issues/1','github_managed','gpt-5','gpt-5','gpt-5',0,'needs_attention',
        'VISUAL_EVIDENCE_INVALID',9999999999999,1,1),
      ('run-other','owner','conn-1','repo-1','identity',1,'copilot-1','org','repo','100','main','owner','42','2',2,
        'API','https://github.com/org/repo/issues/2','github_managed','gpt-5','gpt-5','gpt-5',0,'needs_attention',
        'PIECES_BLOCKED',9999999999999,1,1);
  `);
  expect(settings.update(owner, { version: 0, repositoryEnabled: true, visualEvidenceEnabled: true })).toMatchObject({
    version: 1, visualEvidenceEnabled: true,
  });
  // Turning it on leaves existing next_poll_at values untouched.
  expect(db.prepare("SELECT next_poll_at FROM runs WHERE id='run-visual'").get()).toEqual({ next_poll_at: 9999999999999 });

  const beforeDisable = Date.now();
  expect(settings.update(owner, { version: 1, repositoryEnabled: true, visualEvidenceEnabled: false })).toMatchObject({
    version: 2, visualEvidenceEnabled: false,
  });
  const visualPoll = (db.prepare("SELECT next_poll_at FROM runs WHERE id='run-visual'").get() as { next_poll_at: number }).next_poll_at;
  expect(visualPoll).toBeGreaterThanOrEqual(beforeDisable);
  expect(visualPoll).toBeLessThan(9999999999999);
  expect(db.prepare("SELECT next_poll_at FROM runs WHERE id='run-other'").get()).toEqual({ next_poll_at: 9999999999999 });
  expect(audit().filter(({ action }) => action === 'VISUAL_EVIDENCE_UPDATED')).toHaveLength(2);
});

it('rejects a stale version with SETTINGS_CHANGED', () => {
  const { settings, audit } = fixture();
  settings.update(owner, { version: 0, repositoryEnabled: true, teamRuns: 'factory_managed' });
  expect(() => settings.update(owner, { version: 0, repositoryEnabled: true, teamRuns: 'off' })).toThrow('SETTINGS_CHANGED');
  expect(settings.read(owner)).toMatchObject({ version: 1, teamRuns: 'factory_managed' });
  expect(audit()).toHaveLength(2);
});
