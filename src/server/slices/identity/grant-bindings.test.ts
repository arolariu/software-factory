import SQLite from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { createRegistry } from './github-hosts.js';
import { createGrantBindings } from './grant-bindings.js';

const owner = { id: 'owner' };
const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'public-app' }]);
const registration = registry.registration('github.com', 'repository');
let db: SQLite.Database;

beforeEach(() => {
  db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('owner'), ('other');
    INSERT INTO identities(id,user_id,provider,issuer,subject)
      VALUES ('principal','owner','github','github.com','42');
  `);
  db.prepare(`INSERT INTO delegated_grants
    (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('grant','owner','principal','github.com','repository',?,'vault-reference')`)
    .run(registration.binding);
});

afterEach(() => db.close());

it('backfills only proven dotcom bindings', () => {
  const bindings = createGrantBindings({ db, registry, now: () => 1000 });
  const binding = bindings.readGrantBinding(owner, 'grant');
  expect(binding).toMatchObject({
    grantId: 'grant',
    registrationFingerprint: registration.binding,
    principalId: '42',
  });
  expect(binding?.principalFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(db.prepare('SELECT count(*) AS total FROM identity_grant_bindings').get()).toEqual({ total: 1 });
  createGrantBindings({ db, registry, now: () => 2000 });
  expect(db.prepare('SELECT created_at FROM identity_grant_bindings').get()).toEqual({ created_at: 1000 });
});

it('does not infer legacy principal from host', () => {
  db.prepare('UPDATE delegated_grants SET registration_binding=?').run('a'.repeat(64));
  const bindings = createGrantBindings({ db, registry });
  expect(bindings.readGrantBinding(owner, 'grant')).toBeUndefined();
  expect(db.prepare('SELECT count(*) AS total FROM identity_grant_bindings').get()).toEqual({ total: 0 });
});

it('leaves legacy enterprise and Azure principals unbound even with a configured issuer', () => {
  const enterpriseRegistry = createRegistry([{
    hostname: 'tenant.ghe.com',
    label: 'Enterprise',
    registrations: {
      portal: { id: 'enterprise-portal', clientId: 'enterprise-portal', secret: 'unused-fixture' },
      repository: { id: 'enterprise-app', clientId: 'enterprise-app', secret: 'unused-fixture' },
    },
  }]);
  const enterprise = enterpriseRegistry.registration('tenant.ghe.com', 'repository');
  db.exec(`
    INSERT INTO identities(id,user_id,provider,issuer,subject)
      VALUES ('enterprise','owner','github','tenant.ghe.com','42'),
             ('azure','owner','azure_devops','login.microsoftonline.com/tenant','native-id');
  `);
  db.prepare(`INSERT INTO delegated_grants
    (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('enterprise-grant','owner','enterprise','tenant.ghe.com','repository',?,'enterprise-ref')`)
    .run(enterprise.binding);
  db.prepare(`INSERT INTO delegated_grants
    (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('azure-grant','owner','azure','azure-devops','repository',?,'azure-ref')`)
    .run('b'.repeat(64));
  const bindings = createGrantBindings({ db, registry: enterpriseRegistry });
  expect(bindings.readGrantBinding(owner, 'enterprise-grant')).toBeUndefined();
  expect(bindings.readGrantBinding(owner, 'azure-grant')).toBeUndefined();
});

it('does not treat credential refresh as a new authorization binding', () => {
  const bindings = createGrantBindings({ db, registry });
  const original = bindings.readGrantBinding(owner, 'grant');
  db.prepare("UPDATE delegated_grants SET credential_ref='rotated-vault-reference'").run();
  expect(bindings.readGrantBinding(owner, 'grant')).toEqual(original);
  if (!original) throw new Error('Expected the verified binding');
  expect(() => bindings.assertGrantBinding(owner, original)).not.toThrow();
});

it('does not promote a legacy Azure grant without verified Entra object mapping', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const azureRegistry = createRegistry([], {
    tenantId,
    registration: {
      id: 'legacy-azure', clientId: '22222222-2222-4222-8222-222222222222', secret: 'unused-fixture',
    },
  });
  const azureRegistration = azureRegistry.registration('azure-devops', 'repository');
  db.prepare(`INSERT INTO identities(id,user_id,provider,issuer,subject)
    VALUES ('azure-principal','owner','azure_devops',?,'native-azure-id')`)
    .run(azureRegistration.issuer);
  db.prepare(`INSERT INTO delegated_grants
    (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('azure-grant','owner','azure-principal','azure-devops','repository',?,'azure-reference')`)
    .run(azureRegistration.binding);
  const bindings = createGrantBindings({ db, registry: azureRegistry });
  expect(() => bindings.recordVerifiedGrant(owner, 'azure-grant')).toThrow('ACCESS_UNVERIFIED');
  expect(bindings.readGrantBinding(owner, 'azure-grant')).toBeUndefined();
});

it('fences foreign owners, revoked grants and changed registrations without deleting history', () => {
  const bindings = createGrantBindings({ db, registry });
  const original = bindings.readGrantBinding(owner, 'grant');
  if (!original) throw new Error('Expected the verified binding');
  expect(bindings.readGrantBinding({ id: 'other' }, 'grant')).toBeUndefined();
  expect(() => bindings.assertGrantBinding({ id: 'other' }, original)).toThrow('ACCESS_DENIED');
  const replaced = createGrantBindings({
    db,
    registry: createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'replacement-app' }]),
  });
  expect(replaced.readGrantBinding(owner, 'grant')).toBeUndefined();
  expect(() => replaced.assertGrantBinding(owner, original)).toThrow('ACCESS_DENIED');
  db.prepare('UPDATE delegated_grants SET revoked_at=2000').run();
  expect(bindings.readGrantBinding(owner, 'grant')).toBeUndefined();
  expect(() => bindings.assertGrantBinding(owner, original)).toThrow('ACCESS_DENIED');
  expect(db.prepare('SELECT principal_id FROM identity_grant_bindings').get()).toEqual({ principal_id: '42' });
});

it('refuses to rewrite the principal captured for an existing grant', () => {
  const bindings = createGrantBindings({ db, registry });
  db.prepare("UPDATE identities SET subject='43' WHERE id='principal'").run();
  expect(() => bindings.recordVerifiedGrant(owner, 'grant')).toThrow('CONNECTION_ACCOUNT_CONFLICT');
  expect(bindings.readGrantBinding(owner, 'grant')).toBeUndefined();
  expect(db.prepare('SELECT principal_id FROM identity_grant_bindings').get()).toEqual({ principal_id: '42' });
});
