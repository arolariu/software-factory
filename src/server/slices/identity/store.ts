import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { AUTHENTICATED_SESSION_TTL_MS, PRE_AUTH_SESSION_TTL_MS, SESSION_NEVER_EXPIRES_AT } from './constants.js';
import { storedProvider, type Registry } from './github-hosts.js';
import type { VerifiedAuthorization, VerifiedRepository } from './oauth.js';
import {
  connectionQuery,
  token,
  type Connection,
  type Grant,
  type Intent,
  type Person,
  type Session,
} from './records.js';
import type { AuthorizationProvider, IdentitySessionPort, Registration } from './types.js';

/**
 * Creates a synchronous SQLite port over `portal_sessions` for anonymous setup admission
 * and atomic session revocation during owner GitHub App rebind transactions.
 */
export function createIdentitySessionPort(
  db: SQLite.Database,
  now: () => number = Date.now,
): IdentitySessionPort {
  const selectAnonymousCsrf = db.prepare<[string, number], { csrf_token: string }>(
    'SELECT csrf_token FROM portal_sessions WHERE session_hash=? AND user_id IS NULL AND expires_at>?',
  );
  const purgeExpired = db.prepare<[number]>('DELETE FROM portal_sessions WHERE expires_at<=?');
  const insertAnonymous = db.prepare<[string, string, number]>(
    'INSERT INTO portal_sessions (session_hash,csrf_token,expires_at) VALUES (?,?,?)',
  );
  const verifyAnonymous = db.prepare<[string, string, number], { 1: number }>(
    'SELECT 1 FROM portal_sessions WHERE session_hash=? AND csrf_token=? AND user_id IS NULL AND expires_at>?',
  );
  const extendAnonymous = db.prepare<[number, string, number]>(
    'UPDATE portal_sessions SET expires_at=? WHERE session_hash=? AND user_id IS NULL AND expires_at>?',
  );
  const deleteByBinding = db.prepare<[string]>(
    'DELETE FROM portal_sessions WHERE registration_binding=?',
  );
  const deleteAnonymousByHash = db.prepare<[string]>(
    'DELETE FROM portal_sessions WHERE user_id IS NULL AND session_hash=?',
  );

  return {
    issuePreSession(sessionId?: string): { csrfToken: string; sessionId?: string } {
      const existing = sessionId ? selectAnonymousCsrf.get(sha256Hex(sessionId), now()) : undefined;
      if (existing) return { csrfToken: existing.csrf_token };
      const csrfToken = token();
      const id = token();
      db.transaction(() => {
        const at = now();
        purgeExpired.run(at);
        insertAnonymous.run(sha256Hex(id), csrfToken, at + PRE_AUTH_SESSION_TTL_MS);
      }).immediate();
      return { csrfToken, sessionId: id };
    },
    validateAnonymousCsrf(sessionId: string, csrfToken: string): boolean {
      return verifyAnonymous.get(sha256Hex(sessionId), csrfToken, now()) !== undefined;
    },
    extendAnonymousSession(sessionHash: string, at: number, expiresAt: number): boolean {
      return extendAnonymous.run(expiresAt, sessionHash, at).changes === 1;
    },
    revokeSessionsForRebind(
      registrationBinding: string,
      anonymousSessionHashes: readonly string[],
    ): void {
      deleteByBinding.run(registrationBinding);
      for (const hash of anonymousSessionHashes) {
        deleteAnonymousByHash.run(hash);
      }
    },
  };
}

/** Configuration dependencies for {@link createIdentityStore}. */
interface IdentityStoreOptions {
  db: SQLite.Database;
  registry: Registry;
  now: () => number;
  keepSignedIn?: true | undefined;
}

/** Creates the SQLite persistence store for sessions, identities, delegated grants, and repository access state. */
export function createIdentityStore({ db, registry, now, keepSignedIn }: IdentityStoreOptions) {
  // Until sign-in a session has no user. From then on it also ends with the owner's portal grant.
  const liveSessions = `SELECT s.* FROM portal_sessions s
    WHERE expires_at>? AND (user_id IS NULL OR EXISTS (
      SELECT 1 FROM delegated_grants g WHERE g.user_id=s.user_id AND g.identity_id=s.identity_id
        AND g.purpose='portal' AND g.registration_binding=s.registration_binding AND g.revoked_at IS NULL
    ))`;
  const liveSession = db.prepare<[number, string], Session>(`${liveSessions} AND session_hash=?`);
  const liveSessionsOf = db.prepare<[number, string], Session>(`${liveSessions} AND user_id=?`);
  const grantById = db.prepare<[string, string], Grant>('SELECT * FROM delegated_grants WHERE id = ? AND user_id = ?');
  const connectionById = db.prepare<[string, string], Connection>(`${connectionQuery} AND c.id = ?`);
  const connectionByUrl = db.prepare<[string, string, string], Connection>(
    `${connectionQuery} AND r.provider = ? AND r.canonical_url = ? COLLATE NOCASE`,
  );
  const connectionsOf = db.prepare<[string], Connection>(`${connectionQuery} ORDER BY r.name,c.id`);
  const deleteExpiredSessions = db.prepare('DELETE FROM portal_sessions WHERE expires_at <= ?');
  const deleteSessionsOf = db.prepare('DELETE FROM portal_sessions WHERE user_id=?');
  // This database may come from a desktop app.
  if (!keepSignedIn) db.prepare('DELETE FROM portal_sessions WHERE expires_at=?').run(SESSION_NEVER_EXPIRES_AT);
  const insertSession = db.prepare(`INSERT INTO portal_sessions
    (session_hash,csrf_token,user_id,identity_id,host_id,registration_binding,expires_at) VALUES (?,?,?,?,?,?,?)`);
  const denyConnection = db.prepare(`UPDATE connection_access SET denied_at=? WHERE connection_id=? AND user_id=? AND generation=?
    AND EXISTS (SELECT 1 FROM repo_connections c WHERE c.id=connection_id AND c.retired_at IS NULL AND c.generation=?)`);
  const verifyConnection = db.prepare(`UPDATE connection_access SET access_verified_at=?
    WHERE connection_id=? AND user_id=? AND generation=? AND denied_at IS NULL
    AND EXISTS (SELECT 1 FROM repo_connections c WHERE c.id=connection_id AND c.retired_at IS NULL AND c.generation=?)`);
  const advanceGeneration = db.prepare('UPDATE repo_connections SET generation=generation+1 WHERE id=? AND user_id=?');
  const clearVerification = db.prepare(
    'UPDATE connection_access SET access_verified_at=NULL WHERE connection_id=? AND user_id=?',
  );
  const identityBySubject = db.prepare<[string, string, string], Person>(
    'SELECT * FROM identities WHERE provider = ? AND issuer = ? AND subject = ?',
  );
  const insertUser = db.prepare('INSERT INTO users (id) VALUES (?)');
  const upsertIdentity = db.prepare(`INSERT INTO identities (id,user_id,provider,issuer,subject,display_name,avatar_url,login) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, avatar_url=excluded.avatar_url,
      login=COALESCE(excluded.login, identities.login)`);
  const upsertRepository = db.prepare(`INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url,name)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,canonical_host,provider_scope,provider_repo_id)
    DO UPDATE SET canonical_url=excluded.canonical_url, name=excluded.name`);
  const repositoryByProviderId = db.prepare<[string, string, string, string], { id: string }>(
    'SELECT id FROM repositories WHERE provider=? AND canonical_host=? AND provider_scope=? AND provider_repo_id=?',
  );
  const currentConnection = db.prepare<[string, string], { id: string; generation: number }>(
    'SELECT id, generation FROM repo_connections WHERE user_id=? AND repo_id=? AND retired_at IS NULL',
  );
  const insertConnection = db.prepare(
    'INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES (?,?,?,?,?)',
  );
  const setGeneration = db.prepare('UPDATE repo_connections SET generation=? WHERE id=?');
  const upsertAccess = db.prepare(`INSERT INTO connection_access
    (connection_id,repo_id,user_id,identity_id,grant_id,generation,access_verified_at,denied_at)
    VALUES (?,?,?,?,?,?,?,NULL) ON CONFLICT(connection_id)
    DO UPDATE SET grant_id=excluded.grant_id,generation=excluded.generation,access_verified_at=excluded.access_verified_at,denied_at=NULL`);

  const registered = ({ host_id: host, registration_binding: binding }: Session) =>
    !host || registry.bound(host, 'portal', binding ?? '') !== undefined;

  function getSessionByHash(sessionHash: string): Session | undefined {
    const row = liveSession.get(now(), sessionHash);
    return row && registered(row) ? row : undefined;
  }

  function hasSession(owner: string): boolean {
    return liveSessionsOf.all(now(), owner).some(registered);
  }

  const getSession = (id: string) => getSessionByHash(sha256Hex(id));
  const getGrant = (id: string, owner: string) => grantById.get(id, owner);
  const getConnection = (id: string, owner: string) => connectionById.get(owner, id);
  const findConnection = (owner: string, provider: AuthorizationProvider, canonicalUrl: string) => connectionByUrl.get(owner, storedProvider(provider), canonicalUrl);
  const listConnections = (owner: string) => connectionsOf.all(owner);
  const bound = (grant: Grant) => registry.bound(grant.host_id, grant.purpose, grant.registration_binding);

  function createSession(owner: string | null, person: string | null, registration?: Registration) {
    const id = token();
    const csrfToken = token();
    deleteExpiredSessions.run(now());
    insertSession.run(
      sha256Hex(id),
      csrfToken,
      owner,
      person,
      registration?.hostId ?? null,
      registration?.binding ?? null,
      keepSignedIn && owner !== null
        ? SESSION_NEVER_EXPIRES_AT
        : now() + (owner === null ? PRE_AUTH_SESSION_TTL_MS : AUTHENTICATED_SESSION_TTL_MS),
    );
    return { sessionId: id, csrfToken };
  }

  function endSessions(owner: string): void {
    deleteSessionsOf.run(owner);
  }

  function readGrant(
    connectionId: string,
    requester: Requester,
    at = now(),
  ): 'valid' | 'denied' | 'unverified' {
    const connection = getConnection(connectionId, requester.id);
    if (!connection || connection.denied_at !== null) return 'denied';
    const grant = connection.grant_id ? getGrant(connection.grant_id, requester.id) : undefined;
    if (!grant || grant.purpose !== 'repository' || !bound(grant) || grant.revoked_at !== null) {
      return 'denied';
    }
    if (
      connection.verified_generation !== connection.generation ||
      connection.access_verified_at === null ||
      at < connection.access_verified_at
    ) {
      return 'unverified';
    }
    return at - connection.access_verified_at < PRE_AUTH_SESSION_TTL_MS ? 'valid' : 'unverified';
  }

  function markConnectionDenied(connectionId: string, requester: Requester, generation: number): boolean {
    return (
      denyConnection.run(now(), connectionId, requester.id, generation, generation).changes === 1
    );
  }

  function markConnectionVerified(connectionId: string, requester: Requester, generation: number): void {
    verifyConnection.run(
      now(),
      connectionId,
      requester.id,
      generation,
      generation,
    );
  }

  function recordRepositoryDenial(requester: Requester, intent: Intent, subject: string) {
    if (!intent.connection) return undefined;
    const original = getConnection(intent.connection.id, requester.id);
    return original?.subject === subject && markConnectionDenied(original.id, requester, intent.connection.generation)
      ? original.id : undefined;
  }

  function disconnectRepository(connectionId: string, requester: Requester): void {
    db.transaction(() => {
      const original = getConnection(connectionId, requester.id);
      if (!original) throw new ApiFailure('NOT_FOUND');
      markConnectionDenied(connectionId, requester, original.generation);
      advanceGeneration.run(
        connectionId,
        requester.id,
      );
      clearVerification.run(
        connectionId,
        requester.id,
      );
    }).immediate();
  }

  function persistPerson(
    owner: string | null,
    registration: Registration,
    proof: VerifiedAuthorization,
  ): Person {
    const provider = storedProvider(registration.provider);
    // Delegated accounts do not become portal sign-in identities merely by being linked.
    const issuer = registration.purpose === 'portal' ? `portal:${registration.issuer}` : registration.issuer;
    const current = identityBySubject.get(provider, issuer, proof.subject);
    if (current && owner !== null && current.user_id !== owner) {
      throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
    }
    const userId = current?.user_id ?? owner ?? randomUUID();
    if (!current && owner === null) {
      insertUser.run(userId);
    }
    const id = current?.id ?? randomUUID();
    const login = proof.login?.trim() ? proof.login.trim() : null;
    upsertIdentity.run(
      id,
      userId,
      provider,
      issuer,
      proof.subject,
      proof.label,
      proof.avatarUrl,
      login,
    );
    return {
      id,
      user_id: userId,
      provider,
      issuer,
      subject: proof.subject,
      display_name: proof.label,
      avatar_url: proof.avatarUrl,
      login: login ?? current?.login ?? null,
    };
  }

  function persistConnection(
    person: Person,
    registration: Registration,
    pending: Intent,
    repo: VerifiedRepository,
    grantId: string,
  ): string {
    const original = pending.connection && getConnection(pending.connection.id, person.user_id);
    if (
      pending.connection &&
      (!original ||
        original.generation !== pending.connection.generation ||
        original.identity_id !== person.id ||
        original.canonical_host !== repo.host ||
        original.provider_repo_id !== repo.id ||
        original.provider_scope !== repo.scope)
    ) {
      throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
    }
    const canonical = registry.repository(repo.url, registration.provider);
    if (repo.host !== pending.target?.host || canonical.hostId !== registration.hostId) {
      throw new ApiFailure('PROVIDER_ERROR');
    }
    upsertRepository.run(
      randomUUID(),
      person.provider,
      repo.host,
      repo.scope,
      repo.id,
      repo.url,
      repo.name,
    );
    const row = repositoryByProviderId.get(person.provider, repo.host, repo.scope, repo.id);
    if (!row) throw new ApiFailure('INTERNAL_ERROR');
    const existing = currentConnection.get(person.user_id, row.id);
    if (existing?.id !== pending.connection?.id) {
      throw new ApiFailure('CONNECTION_ACCOUNT_CONFLICT');
    }
    const id = existing?.id ?? randomUUID();
    const generation = existing ? existing.generation + 1 : 1;
    if (!existing) {
      insertConnection.run(id, row.id, person.user_id, person.id, now());
    } else {
      setGeneration.run(generation, id);
    }
    upsertAccess.run(
      id,
      row.id,
      person.user_id,
      person.id,
      grantId,
      generation,
      now(),
    );
    return id;
  }

  return {
    getSession,
    getSessionByHash,
    hasSession,
    createSession,
    endSessions,
    getGrant,
    getConnection,
    findConnection,
    listConnections,
    bound,
    readGrant,
    markConnectionDenied,
    markConnectionVerified,
    recordRepositoryDenial,
    disconnectRepository,
    persistPerson,
    persistConnection,
  };
}
