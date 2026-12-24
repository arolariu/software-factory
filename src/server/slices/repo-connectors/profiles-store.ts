import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import type { Requester } from '../../../shared/core/types.js';
import { ProfileInputSchema, type ProfileInput } from '../../../shared/slices/repo-connectors/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { IdentityModule } from '../identity/module.js';
import type { GitHubAuthorizationProfile, IdentityRepositoryContext } from '../identity/types.js';
import type {
  AuthorizationBinding, BindConnectionInput, ConnectionMetadata, ConnectorProfile, ConnectorRegistration,
} from './types.js';

interface ProfilesStoreOptions {
  db: SQLite.Database;
  identity: Pick<IdentityModule, 'readGrantBinding' | 'assertGrantBinding' | 'readGrant' | 'repositoryContext'>;
  now?: () => number;
}

interface BindingRow extends AuthorizationBinding, ConnectionMetadata {
  profileGeneration: number;
}

export function createGitHubAuthorizationProfileSource(db: SQLite.Database) {
  const select = db.prepare<[], GitHubAuthorizationProfile>(`
    SELECT id,user_id AS ownerId,generation,hostname,client_id AS clientId
    FROM connector_profiles p WHERE kind IN ('github','github_enterprise') AND retired=0
      AND generation=(SELECT max(generation) FROM connector_profiles WHERE id=p.id)
    ORDER BY id
  `);
  return () => select.all();
}

export function createProfilesStore({ db, identity, now = Date.now }: ProfilesStoreOptions) {
  const selectProfile = db.prepare<[string, string, string], ConnectorProfile>(`
    SELECT id,generation,kind,label,hostname,client_id AS clientId,tenant_id AS tenantId
    FROM connector_profiles WHERE id=? AND user_id=?
      AND generation=(SELECT max(generation) FROM connector_profiles WHERE id=?) AND retired=0
  `);
  const selectBinding = db.prepare<[string, string, number], BindingRow>(`
    SELECT connection_id AS connectionId,connection_generation AS connectionGeneration,
      profile_id AS profileId,profile_generation AS profileGeneration,native_repository_id AS repositoryId,
      grant_id AS grantId,registration_fingerprint AS registrationFingerprint,
      principal_id AS principalId,principal_fingerprint AS principalFingerprint,
      project_id AS projectId,area_path AS areaPath,default_work_item_type AS defaultWorkItemType
    FROM repo_connector_bindings WHERE connection_id=? AND user_id=? AND connection_generation=?
  `);

  function readProfile(requester: Requester, profileId: string): ConnectorProfile | undefined {
    return selectProfile.get(profileId, requester.id, profileId);
  }

  const insertProfile = db.prepare(`INSERT INTO connector_profiles
    (id,user_id,generation,kind,label,hostname,client_id,tenant_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insertBinding = db.prepare(`INSERT INTO repo_connector_bindings
    (connection_id,connection_generation,user_id,repo_id,identity_id,profile_id,profile_generation,
     native_repository_id,grant_id,registration_fingerprint,principal_id,principal_fingerprint,
     project_id,area_path,default_work_item_type,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

  function saveProfile(requester: Requester, input: ProfileInput, profileId?: string): ConnectorProfile {
    if (
      !Value.Check(ProfileInputSchema, input) ||
      (profileId === undefined) !== (input.expectedGeneration === null)
    ) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    return db.transaction(() => {
      const original = profileId === undefined ? undefined : readProfile(requester, profileId);
      if (profileId !== undefined && !original) throw new ApiFailure('NOT_FOUND');
      if (original && original.generation !== input.expectedGeneration) throw new ApiFailure('SNAPSHOT_CHANGED');
      const { expectedGeneration: _expected, ...configuration } = input;
      const profile = {
        ...configuration, id: profileId ?? randomUUID(), generation: (original?.generation ?? 0) + 1,
      };
      insertProfile.run(
        profile.id, requester.id, profile.generation, profile.kind, profile.label,
        profile.hostname, profile.clientId, profile.tenantId, now(),
      );
      return profile;
    }).immediate();
  }

  function matchesRegistration(profile: ConnectorProfile, registration: ConnectorRegistration): boolean {
    if (registration.purpose !== 'repository') return false;
    if (profile.kind === 'azure_devops') {
      return registration.provider === 'azure-devops' &&
        registration.hostId === 'azure-devops' &&
        registration.clientId.toLowerCase() === profile.clientId.toLowerCase() &&
        registration.issuer === `login.microsoftonline.com/${profile.tenantId?.toLowerCase()}`;
    }
    return registration.provider === 'github' &&
      registration.hostId === profile.hostname && registration.issuer === profile.hostname &&
      registration.clientId === profile.clientId;
  }

  function candidate(
    requester: Requester, input: BindConnectionInput, registration: ConnectorRegistration,
  ): { binding: AuthorizationBinding; context: IdentityRepositoryContext } | undefined {
    const profile = readProfile(requester, input.profileId);
    if (!profile || profile.generation !== input.profileGeneration) return undefined;
    if (!matchesRegistration(profile, registration) || identity.readGrant(input.connectionId, requester) !== 'valid') {
      return undefined;
    }
    const context = identity.repositoryContext(input.connectionId, requester);
    if (!context || context.generation !== input.connectionGeneration) return undefined;
    const grant = identity.readGrantBinding(requester, context.grantId);
    if (
      !grant || grant.registrationFingerprint !== registration.binding ||
      grant.principalId !== context.subject || context.target.host !== profile.hostname ||
      (context.provider === 'azure_devops') !== (profile.kind === 'azure_devops')
    ) {
      return undefined;
    }
    identity.assertGrantBinding(requester, grant);
    return {
      binding: {
        ...grant, connectionId: context.id, connectionGeneration: context.generation,
        profileId: profile.id, repositoryId: context.repositoryId,
      },
      context,
    };
  }

  function persistBinding(
    requester: Requester, input: BindConnectionInput,
    evidence: { binding: AuthorizationBinding; context: IdentityRepositoryContext },
  ): AuthorizationBinding {
    const metadata = input.metadata ?? { projectId: null, areaPath: null, defaultWorkItemType: null };
    for (const value of Object.values(metadata)) {
      if (value !== null && (
        evidence.context.provider !== 'azure_devops' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)
      )) {
        throw new ApiFailure('INVALID_REQUEST');
      }
    }
    if (evidence.context.provider === 'azure_devops' && metadata.projectId === null) {
      throw new ApiFailure('ACCESS_UNVERIFIED');
    }
    const prior = selectBinding.get(input.connectionId, requester.id, input.connectionGeneration);
    const { binding, context } = evidence;
    if (prior) {
      if (
        prior.profileId !== binding.profileId || prior.profileGeneration !== input.profileGeneration ||
        prior.grantId !== binding.grantId || prior.registrationFingerprint !== binding.registrationFingerprint ||
        prior.principalId !== binding.principalId || prior.principalFingerprint !== binding.principalFingerprint ||
        prior.repositoryId !== binding.repositoryId || prior.projectId !== metadata.projectId ||
        prior.areaPath !== metadata.areaPath || prior.defaultWorkItemType !== metadata.defaultWorkItemType
      ) {
        throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
      }
      return binding;
    }
    insertBinding.run(
      binding.connectionId, binding.connectionGeneration, requester.id, context.repoId, context.identityId,
      binding.profileId, input.profileGeneration, binding.repositoryId, binding.grantId,
      binding.registrationFingerprint, binding.principalId, binding.principalFingerprint,
      metadata.projectId, metadata.areaPath, metadata.defaultWorkItemType, now(),
    );
    return binding;
  }

  function bindConnection(
    requester: Requester, input: BindConnectionInput, registration: ConnectorRegistration,
  ): AuthorizationBinding {
    return db.transaction(() => {
      const evidence = candidate(requester, input, registration);
      if (!evidence) throw new ApiFailure('ACCESS_UNVERIFIED');
      return persistBinding(requester, input, evidence);
    }).immediate();
  }

  function readBinding(requester: Requester, connectionId: string): AuthorizationBinding | undefined {
    if (identity.readGrant(connectionId, requester) === 'denied') return undefined;
    const context = identity.repositoryContext(connectionId, requester);
    if (!context) return undefined;
    const row = selectBinding.get(connectionId, requester.id, context.generation);
    if (!row || row.grantId !== context.grantId || row.repositoryId !== context.repositoryId) return undefined;
    const profile = readProfile(requester, row.profileId);
    if (!profile || profile.generation !== row.profileGeneration) return undefined;
    const { profileGeneration: _generation, projectId: _project, areaPath: _area, defaultWorkItemType: _type, ...binding } = row;
    identity.assertGrantBinding(requester, binding);
    return binding;
  }

  return {
    saveProfile, readProfile, readBinding, bindConnection,
    backfillDotcomBinding(
      requester: Requester, connectionId: string, profileId: string, registration: ConnectorRegistration,
    ): AuthorizationBinding | undefined {
      return db.transaction(() => {
        const profile = readProfile(requester, profileId);
        if (
          !profile || profile.hostname !== 'github.com' ||
          registration.hostId !== 'github.com' || registration.flow !== 'device'
        ) {
          return undefined;
        }
        if (identity.readGrant(connectionId, requester) !== 'valid') return undefined;
        const context = identity.repositoryContext(connectionId, requester);
        if (!context) return undefined;
        const input = {
          connectionId, profileId, profileGeneration: profile.generation,
          connectionGeneration: context.generation,
        };
        const evidence = candidate(requester, input, registration);
        return evidence ? persistBinding(requester, input, evidence) : undefined;
      }).immediate();
    },
  };
}
