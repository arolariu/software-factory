import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { GITHUB_DOTCOM_HOST, PROVIDER_SUBJECT_PATTERN } from './constants.js';
import { storedProvider, type Registry } from './github-hosts.js';
import type { Grant } from './records.js';
import type { GrantBinding, IdentityProvider } from './types.js';

interface GrantedPrincipal extends Grant {
  provider: IdentityProvider;
  issuer: string;
  subject: string;
}

interface GrantBindingsOptions {
  db: SQLite.Database;
  registry: Pick<Registry, 'bound'>;
  now?: () => number;
}

function sameBinding(left: GrantBinding, right: GrantBinding): boolean {
  return left.grantId === right.grantId &&
    left.registrationFingerprint === right.registrationFingerprint &&
    left.principalId === right.principalId &&
    left.principalFingerprint === right.principalFingerprint;
}

export function createGrantBindings({ db, registry, now = Date.now }: GrantBindingsOptions) {
  const selectGrant = db.prepare<[string, string], GrantedPrincipal>(`
    SELECT g.*,i.provider,i.issuer,i.subject FROM delegated_grants g
    JOIN identities i ON i.id=g.identity_id AND i.user_id=g.user_id
    WHERE g.id=? AND g.user_id=? AND g.purpose IN ('repository','copilot')
  `);
  const selectBinding = db.prepare<[string, string], GrantBinding>(`
    SELECT grant_id AS grantId,registration_fingerprint AS registrationFingerprint,
      principal_id AS principalId,principal_fingerprint AS principalFingerprint
    FROM identity_grant_bindings WHERE grant_id=? AND user_id=?
  `);

  function currentBinding(row: GrantedPrincipal): GrantBinding | undefined {
    if (row.provider === 'azure_devops') return undefined;
    const registration = registry.bound(row.host_id, row.purpose, row.registration_binding);
    if (
      !registration || row.revoked_at !== null || row.superseded_by !== null ||
      row.provider !== storedProvider(registration.provider) ||
      row.issuer !== registration.issuer || !PROVIDER_SUBJECT_PATTERN.test(row.subject)
    ) {
      return undefined;
    }
    return {
      grantId: row.id,
      registrationFingerprint: registration.binding,
      principalId: row.subject,
      principalFingerprint: sha256Hex(JSON.stringify([
        'software-factory/principal/v1', row.provider, row.issuer, row.subject,
      ])),
    };
  }

  function readGrantBinding(requester: Requester, grantId: string): GrantBinding | undefined {
    const row = selectGrant.get(grantId, requester.id);
    if (!row) return undefined;
    const current = currentBinding(row);
    const recorded = selectBinding.get(grantId, requester.id);
    return current && recorded && sameBinding(current, recorded) ? recorded : undefined;
  }

  const insertBinding = db.prepare(`INSERT INTO identity_grant_bindings
    (grant_id,user_id,identity_id,purpose,registration_fingerprint,principal_id,principal_fingerprint,created_at)
    VALUES (?,?,?,?,?,?,?,?)`);

  const recordVerifiedGrant = db.transaction((requester: Requester, grantId: string): GrantBinding => {
    const row = selectGrant.get(grantId, requester.id);
    if (row?.provider === 'azure_devops') throw new ApiFailure('ACCESS_UNVERIFIED');
    const current = row && currentBinding(row);
    if (!row || !current) throw new ApiFailure('ACCESS_DENIED');
    const recorded = selectBinding.get(grantId, requester.id);
    if (recorded) {
      if (!sameBinding(current, recorded)) throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
      return recorded;
    }
    insertBinding.run(
      grantId, requester.id, row.identity_id, row.purpose, current.registrationFingerprint,
      current.principalId, current.principalFingerprint, now(),
    );
    return current;
  });

  db.transaction(() => {
    const candidates = db.prepare<[], GrantedPrincipal>(`
      SELECT g.*,i.provider,i.issuer,i.subject FROM delegated_grants g
      JOIN identities i ON i.id=g.identity_id AND i.user_id=g.user_id
      WHERE g.host_id='github.com' AND i.provider='github' AND i.issuer='github.com'
        AND g.purpose IN ('repository','copilot') AND g.revoked_at IS NULL AND g.superseded_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM identity_grant_bindings b WHERE b.grant_id=g.id)
    `).all();
    for (const row of candidates) {
      const registration = registry.bound(row.host_id, row.purpose, row.registration_binding);
      if (
        registration?.hostId === GITHUB_DOTCOM_HOST &&
        registration.flow === 'device' && !registration.secret && currentBinding(row)
      ) {
        recordVerifiedGrant({ id: row.user_id }, row.id);
      }
    }
  }).immediate();

  return {
    readGrantBinding,
    assertGrantBinding(requester: Requester, expected: GrantBinding): void {
      const current = readGrantBinding(requester, expected.grantId);
      if (!current || !sameBinding(current, expected)) throw new ApiFailure('ACCESS_DENIED');
    },
    recordVerifiedGrant: (requester: Requester, grantId: string) =>
      recordVerifiedGrant.immediate(requester, grantId),
  };
}
