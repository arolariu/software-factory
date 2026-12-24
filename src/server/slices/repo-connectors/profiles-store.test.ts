import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { openCredentialVault } from '../identity/credentials.js';
import { createIdentity, createRegistry } from '../identity/module.js';
import { createGitHubAuthorizationProfileSource, createProfilesStore } from './profiles-store.js';

const input = {
  kind: 'github',
  label: 'GitHub',
  hostname: 'github.com',
  clientId: 'public-app',
  tenantId: null,
  expectedGeneration: null,
} as const;
const registry = createRegistry([{ hostname: 'github.com', label: 'GitHub', deviceClientId: 'public-app' }]);
const registration = registry.registration('github.com', 'repository');
const proof = {
  subject: '42',
  label: 'Fixture principal',
  avatarUrl: null,
  tokens: { accessToken: 'fixture-access', refreshToken: null, expiresAt: 100_000 },
};
let db: SQLite.Database;
let vault: ReturnType<typeof openCredentialVault>;
let directory: string;

beforeEach(() => {
  db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  directory = mkdtempSync(join(tmpdir(), 'factory-connector-profiles-'));
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
});

afterEach(() => {
  vault.close();
  db.close();
  rmSync(directory, { recursive: true });
});

function fixture() {
  const identity = createIdentity({
    db, vault, registry, origin: 'https://factory.example', now: () => 1000,
    redeem: async () => { throw new Error('Unexpected network authorization'); },
    refresh: async () => { throw new Error('Unexpected credential refresh'); },
    fetchProfileLogin: async () => ({ login: null }),
    verifyIdentity: async () => { throw new Error('Unexpected identity verification'); },
  });
  const anonymous = identity.csrf(undefined);
  if (!anonymous.sessionId) throw new Error('Expected a pre-session');
  const signed = identity.persistAuthorization(
    anonymous.sessionId,
    { intent: { intent: 'sign_in', hostId: 'github.com' }, target: null, connection: null },
    registry.registration('github.com', 'portal'),
    proof,
  );
  if (!signed.sessionId) throw new Error('Expected a portal session');
  const owner = identity.resolveRequester(signed.sessionId);
  if (!owner) throw new Error('Expected an owner');
  const selected = identity.selectAuthorization(
    'github', { intent: 'connect', repositoryUrl: 'https://github.com/team/repository' },
    signed.sessionId, owner,
  );
  const connected = identity.persistAuthorization(
    signed.sessionId, selected.pending, selected.registration,
    {
      ...proof,
      subject: '84',
      repo: {
        id: '101', host: 'github.com', scope: 'team',
        name: 'repository', url: 'https://github.com/team/repository',
      },
    },
  );
  if (!connected.connectionId) throw new Error('Expected a repository connection');
  const context = identity.repositoryContext(connected.connectionId, owner);
  if (!context) throw new Error('Expected a repository context');
  return {
    identity, owner, context,
    store: createProfilesStore({ db, identity, now: () => 1000 }),
  };
}

it('backfills only proven dotcom bindings', () => {
  const { store, owner, context } = fixture();
  const profile = store.saveProfile(owner, input);
  const proven = store.backfillDotcomBinding(owner, context.id, profile.id, registration);
  expect(proven).toEqual({
    grantId: context.grantId,
    registrationFingerprint: registration.binding,
    principalId: '84',
    principalFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    connectionId: context.id,
    connectionGeneration: context.generation,
    profileId: profile.id,
    repositoryId: '101',
  });
  expect(store.readBinding(owner, context.id)).toEqual(proven);
  expect(store.backfillDotcomBinding(owner, context.id, profile.id, registration)).toEqual(proven);
  expect(db.prepare('SELECT count(*) AS total FROM repo_connector_bindings').get()).toEqual({ total: 1 });
});

it('does not infer legacy principal from host', () => {
  const { store, owner, context } = fixture();
  const profile = store.saveProfile(owner, input);
  db.prepare('UPDATE delegated_grants SET registration_binding=? WHERE id=?')
    .run('a'.repeat(64), context.grantId);
  expect(store.backfillDotcomBinding(owner, context.id, profile.id, registration)).toBeUndefined();
  expect(store.readBinding(owner, context.id)).toBeUndefined();
  expect(db.prepare('SELECT count(*) AS total FROM repo_connector_bindings').get()).toEqual({ total: 0 });
});

it('keeps original authorization after replacement', () => {
  const { store, owner, context } = fixture();
  const profile = store.saveProfile(owner, input);
  const original = store.backfillDotcomBinding(owner, context.id, profile.id, registration);
  if (!original) throw new Error('Expected the original authorization');
  const replacement = store.saveProfile(
    owner, { ...input, clientId: 'replacement-app', expectedGeneration: profile.generation }, profile.id,
  );
  expect(replacement).toMatchObject({ id: profile.id, generation: 2, clientId: 'replacement-app' });
  expect(store.readBinding(owner, context.id)).toBeUndefined();
  const originalReceipt = db.prepare(`SELECT principal_id AS principalId, grant_id AS grantId,
    registration_fingerprint AS registrationFingerprint, profile_generation AS profileGeneration
    FROM repo_connector_bindings WHERE connection_id=? AND connection_generation=?`)
    .get(context.id, context.generation);
  expect(originalReceipt).toEqual({
    principalId: '84', grantId: original.grantId,
    registrationFingerprint: registration.binding, profileGeneration: 1,
  });
  expect(db.prepare('SELECT client_id FROM connector_profiles WHERE id=? AND generation=1').get(profile.id))
    .toEqual({ client_id: 'public-app' });
});

it('requires an explicit update target and current generation while keeping profiles owner-bound', () => {
  const { store, owner } = fixture();
  const profile = store.saveProfile(owner, input);
  db.prepare("INSERT INTO users VALUES ('other')").run();
  expect(() => store.saveProfile(owner, { ...input, expectedGeneration: 1 })).toThrow('INVALID_REQUEST');
  expect(() => store.saveProfile(owner, input, profile.id)).toThrow('INVALID_REQUEST');
  expect(() => store.saveProfile({ id: 'other' }, { ...input, expectedGeneration: 1 }, profile.id))
    .toThrow('NOT_FOUND');
  expect(store.readProfile({ id: 'other' }, profile.id)).toBeUndefined();
  store.saveProfile(owner, { ...input, label: 'Renamed', expectedGeneration: 1 }, profile.id);
  expect(() => store.saveProfile(owner, { ...input, expectedGeneration: 1 }, profile.id))
    .toThrow('SNAPSHOT_CHANGED');
  expect(store.readProfile(owner, profile.id)).toMatchObject({ generation: 2, label: 'Renamed' });
  const unsupported = { ...input, clientSecret: true };
  expect(() => store.saveProfile(owner, unsupported)).toThrow('INVALID_REQUEST');
});

it('supplies only current non-secret GitHub registration descriptors to identity', () => {
  const { store, owner } = fixture();
  const source = createGitHubAuthorizationProfileSource(db);
  const profile = store.saveProfile(owner, input);
  store.saveProfile(owner, { ...input, clientId: 'updated-app', expectedGeneration: 1 }, profile.id);
  store.saveProfile(owner, {
    kind: 'azure_devops', label: 'Azure', hostname: 'dev.azure.com',
    clientId: '22222222-2222-4222-8222-222222222222',
    tenantId: '11111111-1111-4111-8111-111111111111', expectedGeneration: null,
  });
  expect(source()).toEqual([{
    id: profile.id, ownerId: owner.id, generation: 2, hostname: 'github.com', clientId: 'updated-app',
  }]);
  db.prepare('UPDATE connector_profiles SET retired=1 WHERE id=? AND generation=2').run(profile.id);
  expect(source()).toEqual([]);
});

it('does not authorize another App, owner or connection generation', () => {
  const { store, owner, context, identity } = fixture();
  const wrongApp = store.saveProfile(owner, { ...input, clientId: 'another-app' });
  expect(store.backfillDotcomBinding(owner, context.id, wrongApp.id, registration)).toBeUndefined();
  const profile = store.saveProfile(owner, input);
  const binding = store.bindConnection(owner, {
    connectionId: context.id, connectionGeneration: context.generation,
    profileId: profile.id, profileGeneration: profile.generation,
  }, registration);
  expect(binding.connectionGeneration).toBe(1);
  expect(store.readBinding({ id: 'other' }, context.id)).toBeUndefined();
  identity.disconnectRepository(context.id, owner);
  expect(store.readBinding(owner, context.id)).toBeUndefined();
  expect(() => store.bindConnection(owner, {
    connectionId: context.id, connectionGeneration: context.generation,
    profileId: profile.id, profileGeneration: profile.generation,
  }, registration)).toThrow('ACCESS_UNVERIFIED');
});

it('rejects Azure Boards options on a GitHub connection', () => {
  const { store, owner, context } = fixture();
  const profile = store.saveProfile(owner, input);
  expect(() => store.bindConnection(owner, {
    connectionId: context.id, connectionGeneration: context.generation,
    profileId: profile.id, profileGeneration: profile.generation,
    metadata: { projectId: 'unrelated-project', areaPath: null, defaultWorkItemType: null },
  }, registration)).toThrow('INVALID_REQUEST');
});

it('persists verified Azure scope without allowing same-generation scope replacement', () => {
  const owner = { id: 'azure-owner' };
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const clientId = '22222222-2222-4222-8222-222222222222';
  const issuer = `login.microsoftonline.com/${tenantId}`;
  const grant = {
    grantId: 'azure-grant', registrationFingerprint: 'c'.repeat(64),
    principalId: 'native-azure-principal', principalFingerprint: 'd'.repeat(64),
  };
  db.exec(`
    INSERT INTO users VALUES ('azure-owner');
    INSERT INTO repositories(id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('azure-repo','azure_devops','dev.azure.com','organization','native-repo',
        'https://dev.azure.com/organization/Project/_git/Repository');
  `);
  db.prepare(`INSERT INTO identities(id,user_id,provider,issuer,subject)
    VALUES ('azure-identity','azure-owner','azure_devops',?,'native-azure-principal')`).run(issuer);
  db.prepare(`INSERT INTO delegated_grants
    (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
    VALUES ('azure-grant','azure-owner','azure-identity','azure-devops','repository',?,'opaque-reference')`)
    .run(grant.registrationFingerprint);
  db.prepare(`INSERT INTO identity_grant_bindings
    (grant_id,user_id,identity_id,purpose,registration_fingerprint,principal_id,principal_fingerprint,created_at)
    VALUES ('azure-grant','azure-owner','azure-identity','repository',?,'native-azure-principal',?,1)`)
    .run(grant.registrationFingerprint, grant.principalFingerprint);
  db.exec(`INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at)
    VALUES ('azure-connection','azure-repo','azure-owner','azure-identity',1)`);
  const store = createProfilesStore({
    db,
    identity: {
      readGrant: (): 'valid' => 'valid',
      readGrantBinding: () => grant,
      assertGrantBinding: () => {},
      repositoryContext: () => ({
        id: 'azure-connection', repoId: 'azure-repo', generation: 1, grantId: grant.grantId,
        provider: 'azure_devops', repositoryId: 'native-repo', scope: 'organization',
        subject: grant.principalId, identityId: 'azure-identity',
        target: { host: 'dev.azure.com', scope: 'organization', project: 'Project', name: 'Repository' },
      }),
    },
  });
  const profile = store.saveProfile(owner, {
    kind: 'azure_devops', label: 'Azure DevOps', hostname: 'dev.azure.com',
    clientId, tenantId, expectedGeneration: null,
  });
  const authorization = {
    binding: grant.registrationFingerprint, clientId, issuer, hostId: 'azure-devops',
    provider: 'azure-devops', purpose: 'repository', flow: 'device',
  } as const;
  const target = {
    connectionId: 'azure-connection', connectionGeneration: 1,
    profileId: profile.id, profileGeneration: profile.generation,
  };
  expect(() => store.bindConnection(owner, target, authorization)).toThrow('ACCESS_UNVERIFIED');
  const metadata = {
    projectId: '33333333-3333-4333-8333-333333333333',
    areaPath: 'Project\\Area', defaultWorkItemType: 'Issue',
  };
  store.bindConnection(owner, { ...target, metadata }, authorization);
  expect(db.prepare(`SELECT project_id,area_path,default_work_item_type FROM repo_connector_bindings
    WHERE connection_id='azure-connection'`).get()).toEqual({
    project_id: '33333333-3333-4333-8333-333333333333',
    area_path: 'Project\\Area', default_work_item_type: 'Issue',
  });
  expect(() => store.bindConnection(owner, {
    ...target, metadata: { ...metadata, areaPath: 'Project\\Other' },
  }, authorization)).toThrow('CONNECTION_ACCOUNT_CONFLICT');
});
