import { randomUUID, timingSafeEqual } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { fallbackOwnerAliasFromHash, sanitizeOwnerAlias } from '../../../shared/slices/artifacts/manifest.js';
import type { Requester } from '../../../shared/core/types.js';
import type {
  AuthorizationIntent,
  AuthorizationProvider,
  CopilotAccountsDto,
  MeDto,
} from '../../../shared/slices/identity/schemas.js';
import type { LinkedAuthorizationInput, LinkedFlowDto } from '../../../shared/slices/repo-connectors/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import {
  CONNECTION_ACCESS_BY_GRANT,
  COPILOT_USER_TOKEN_PATTERN,
  GITHUB_DOTCOM_HOST,
  PRE_AUTH_SESSION_TTL_MS,
} from './constants.js';
import { withVaultCompensation, type CredentialVault } from './credentials.js';
import { apiProvider, type Registry } from './github-hosts.js';
import { createGrantBindings } from './grant-bindings.js';
import { createLinkedAuthorization } from './linked-authorization.js';
import {
  authorizationUrl,
  RepositoryAuthorizationDenied,
  type createOAuthTransport,
  type VerifiedAuthorization,
} from './oauth.js';
import {
  destination,
  purposeOf,
  token,
  vaultBinding,
  type Grant,
  type Intent,
  type PendingAuthorization,
  type Person,
  type Session,
} from './records.js';
import { createIdentitySessionPort, createIdentityStore } from './store.js';
import type {
  CopilotLaunchAccount,
  GrantBinding,
  IdentityConnectionSummary,
  IdentityPort,
  IdentityRepositoryContext,
  IdentitySessionPort,
  OwnerAliasResolution,
  Purpose,
  Registration,
  RepoTarget,
  Tokens,
} from './types.js';

export {
  createCopilotCatalog,
  inspectCatalogWithSdk,
  type CatalogInspection,
} from './copilot-catalog.js';
export {
  assertCanStartWithoutVault,
  CredentialCleanupError,
  CredentialRestoreError,
  openApplicationVault,
  type CredentialVault,
} from './credentials.js';
export { createLocalConnectionRecords } from './local-connections.js';
export { createGitHubDeviceFlow, githubDeviceApproval } from './device-flow.js';
export {
  createRegistry,
  isGitHubName,
  type Registry,
} from './github-hosts.js';
export {
  createOAuthTransport,
  RepositoryAuthorizationDenied,
  type VerifiedAuthorization,
} from './oauth.js';
export { purposeOf, type Intent } from './records.js';
export { createIdentitySessionPort, type IdentitySessionPort, type Registration, type Tokens };

type Transport = Pick<
  ReturnType<typeof createOAuthTransport>,
  'redeem' | 'refresh' | 'fetchProfileLogin' | 'verifyIdentity'
>;

/** Configuration dependencies for {@link createIdentity}. */
export interface IdentityOptions extends Transport {
  db: SQLite.Database;
  vault: CredentialVault;
  origin: string;
  registry: Registry;
  onRepositoryDenied?: (connectionId: string) => void;
  fetcher?: typeof fetch;
  now?: () => number;
  /** Desktop only: a session lasts until sign-out. */
  keepSignedIn?: true | undefined;
}

/** Public cross-slice domain module surface produced by {@link createIdentity}. */
export interface IdentityModule extends Omit<IdentityPort, 'copilotCatalog'> {
  resolveRequester(sessionId: string): Requester | null;
  csrf(sessionId: string | undefined): { csrfToken: string; sessionId?: string };
  verifyCsrf(sessionId: string, csrf: string): boolean;
  githubHosts: Registry['githubHosts'];
  beginAuthorization(
    provider: AuthorizationProvider,
    intent: AuthorizationIntent,
    sessionId: string,
    requester: Requester | null,
  ): { authorizationUrl: string };
  completeAuthorization(
    provider: AuthorizationProvider,
    sessionId: string,
    input: { state: string; code: string | null },
  ): Promise<{ redirectTo: string; sessionId?: string; connectionId?: string }>;
  logout(requester: Requester, sessionId: string): void;
  me(requester: Requester): MeDto;
  copilotAccounts(requester: Requester): CopilotAccountsDto;
  setDefaultCopilotAccount(requester: Requester, accountId: string | null): void;
  readGrant(connectionId: string, requester: Requester, at?: number): 'valid' | 'denied' | 'unverified';
  readTokens(grantId: string, requester: Requester): Promise<Tokens>;
  readGrantBinding(requester: Requester, grantId: string): GrantBinding | undefined;
  assertGrantBinding(requester: Requester, expected: GrantBinding): void;
  beginLinkedAuthorization(requester: Requester, sessionId: string, input: LinkedAuthorizationInput): Promise<LinkedFlowDto>;
  pollLinkedAuthorization(requester: Requester, flowId: string): Promise<LinkedFlowDto>;
  cancelLinkedAuthorization(requester: Requester, flowId: string): LinkedFlowDto;
  resolveOwnerAlias(requester: Requester): Promise<OwnerAliasResolution>;
  copilotLaunchAccount(requester: Requester, explicitId?: string): CopilotLaunchAccount | undefined;
  readCopilotToken(accountId: string, requester: Requester): Promise<string>;
  selectAuthorization(
    provider: AuthorizationProvider,
    intent: AuthorizationIntent,
    sessionId: string,
    requester: Requester | null,
  ): { registration: Registration; pending: Intent };
  persistAuthorization(
    sessionId: string,
    intent: Intent,
    registration: Registration,
    proof: VerifiedAuthorization,
    authorize?: () => void,
  ): { redirectTo: string; sessionId?: string; connectionId?: string };
  isRequesterSession(sessionHash: string, requester: Requester): boolean;
  /** Tells whether this owner is signed in anywhere. Their portal grant can't, because it outlives signing out. */
  hasSession(requester: Requester): boolean;
  recordRepositoryDenial(requester: Requester, intent: Intent, subject: string, pending?: () => boolean): void;
  disconnectRepository(connectionId: string, requester: Requester): void;
  connectionGeneration(connectionId: string, requester: Requester): number | undefined;
  /** Stored GitHub identities for local impact checks only, never proof of access. */
  githubRepositoryMetadata(requester: Requester): { id: string; generation: number; host: string; repositoryId: string }[];
  repositoryContext(connectionId: string, requester: Requester): IdentityRepositoryContext | undefined;
  markConnectionVerified(connectionId: string, requester: Requester, generation: number): void;
  accessCheckedAt(connectionId: string, requester: Requester): number | null;
  connections(requester: Requester): { items: IdentityConnectionSummary[] };
  markConnectionDenied(connectionId: string, requester: Requester, generation: number): boolean;
}

/**
 * Constructs the `identity` domain module managing portal sessions, CSRF verification,
 * OAuth/device authorization persistence, vault-backed token rotation, and Copilot accounts.
 */
export function createIdentity({
  db,
  vault,
  origin,
  registry,
  onRepositoryDenied,
  redeem,
  refresh,
  fetchProfileLogin,
  verifyIdentity,
  fetcher = fetch,
  now = Date.now,
  keepSignedIn,
}: IdentityOptions): IdentityModule {
  const inFlight = new Map<string, Promise<Tokens>>();
  const grantBindings = createGrantBindings({ db, registry, now });
  const store = createIdentityStore({ db, registry, now, keepSignedIn });
  const { getSession, getGrant, getConnection, bound } = store;
  const callbackUrl = (provider: AuthorizationProvider) => `${origin}/auth/${provider}/callback`;

  function selectAuthorization(
    provider: AuthorizationProvider,
    intent: AuthorizationIntent,
    sessionId: string,
    requester: Requester | null,
  ) {
    const session = getSession(sessionId);
    const owner = requester?.id ?? null;
    const purpose = purposeOf(intent);
    if (!session || session.user_id !== owner || (purpose !== 'portal' && owner === null)) {
      throw new ApiFailure('AUTH_REQUIRED');
    }
    let hostId: string;
    let target: RepoTarget | null = null;
    let connection: Intent['connection'] = null;
    if ('hostId' in intent) {
      hostId = intent.hostId;
    } else if (intent.intent === 'reconnect_copilot') {
      const existing = getGrant(intent.copilotAccountId, owner ?? '');
      if (existing?.purpose !== 'copilot' || existing.superseded_by !== null) {
        throw new ApiFailure('NOT_FOUND');
      }
      hostId = existing.host_id;
    } else {
      const reconnect =
        intent.intent === 'reconnect' ? getConnection(intent.connectionId, owner ?? '') : undefined;
      if (intent.intent === 'reconnect' && !reconnect) throw new ApiFailure('NOT_FOUND');
      const selection = registry.repository(
        reconnect?.canonical_url ?? ('repositoryUrl' in intent ? intent.repositoryUrl : ''),
        provider,
      );
      hostId = selection.hostId;
      target = selection.target;
      const { host, scope, project, name } = target;
      const repoPath = [scope, ...(project === null ? [] : [project, '_git']), name]
        .map(encodeURIComponent)
        .join('/');
      const existing =
        reconnect ?? store.findConnection(owner ?? '', provider, `https://${host}/${repoPath}`);
      if (existing) connection = { id: existing.id, generation: existing.generation };
    }
    const registration = registry.registration(hostId, purpose);
    if (registration.provider !== provider) throw new ApiFailure('INVALID_REQUEST');
    return { registration, pending: { intent, target, connection } satisfies Intent };
  }

  const deleteExpiredIntents = db.prepare('DELETE FROM oauth_intents WHERE expires_at <= ?');
  const insertIntent = db.prepare(`INSERT INTO oauth_intents
    (state_hash,session_hash,provider,host_id,registration_binding,intent_json,verifier,expires_at) VALUES (?,?,?,?,?,?,?,?)`);
  const redeemIntent = db.prepare<[string, string, string, number], PendingAuthorization>(`DELETE FROM oauth_intents
    WHERE state_hash=? AND session_hash=? AND provider=? AND expires_at>?
    RETURNING host_id, registration_binding, intent_json, verifier`);
  const grantOfRegistration = db.prepare<[string, string, string, string], Grant>(
    'SELECT * FROM delegated_grants WHERE user_id=? AND identity_id=? AND purpose=? AND registration_binding=?',
  );
  const upsertGrant = db.prepare(`INSERT INTO delegated_grants
    (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref,revoked_at) VALUES (?,?,?,?,?,?,?,NULL)
    ON CONFLICT(id) DO UPDATE SET credential_ref=excluded.credential_ref,revoked_at=NULL,superseded_by=NULL`);
  const supersedeGrant = db.prepare('UPDATE delegated_grants SET superseded_by=?,revoked_at=? WHERE id=?');
  const replaceDefaultAccount = db.prepare('UPDATE copilot_defaults SET account_id=? WHERE user_id=? AND account_id=?');
  const deleteSession = db.prepare('DELETE FROM portal_sessions WHERE session_hash=?');
  const subjectOf = db.prepare<[string, string], { subject: string }>(
    'SELECT subject FROM identities WHERE id=? AND user_id=?',
  );
  const rotateGrantCredential = db.prepare(`UPDATE delegated_grants SET credential_ref=? WHERE id=? AND user_id=?
    AND credential_ref=? AND revoked_at IS NULL`);
  const revokeGrant = db.prepare('UPDATE delegated_grants SET revoked_at=? WHERE id=? AND credential_ref=?');
  const denyGrantAccess = db.prepare<[number, string], string>(`UPDATE connection_access SET access_verified_at=NULL, denied_at=?
    WHERE grant_id=? RETURNING connection_id`).pluck();
  const deleteOwnSession = db.prepare('DELETE FROM portal_sessions WHERE user_id=? AND session_hash=?');
  const portalIdentities = db.prepare<[string], Person>(
    "SELECT * FROM identities WHERE user_id=? AND issuer LIKE 'portal:%'",
  );
  const linkedIdentities = db.prepare<[string], Person>(`SELECT DISTINCT i.* FROM identities i
    JOIN delegated_grants g ON g.identity_id=i.id WHERE i.user_id=? AND g.purpose IN ('portal','repository')`);
  const copilotGrants = db.prepare<[string], Grant & { display_name: string }>(`SELECT g.*, i.display_name FROM delegated_grants g
    JOIN identities i ON i.id=g.identity_id WHERE g.user_id=? AND g.purpose='copilot' AND g.superseded_by IS NULL
    ORDER BY i.display_name,g.id`);
  const defaultAccount = db.prepare<[string], { account_id: string }>(
    'SELECT account_id FROM copilot_defaults WHERE user_id=?',
  );
  const clearDefaultAccount = db.prepare('DELETE FROM copilot_defaults WHERE user_id=?');
  const setDefaultAccount = db.prepare(
    'INSERT INTO copilot_defaults (user_id,account_id) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET account_id=excluded.account_id',
  );
  const portalGrant = db.prepare<[string, string], Grant>(
    "SELECT * FROM delegated_grants WHERE user_id=? AND identity_id=? AND purpose='portal' AND revoked_at IS NULL AND superseded_by IS NULL",
  );
  const setLogin = db.prepare('UPDATE identities SET login=? WHERE id=?');
  const publicGitHubIdentity = db.prepare<[string, string], { id: string }>(
    "SELECT id FROM identities WHERE id=? AND user_id=? AND provider='github' AND issuer='github.com'",
  );

  function beginAuthorization(
    provider: AuthorizationProvider,
    intent: AuthorizationIntent,
    sessionId: string,
    requester: Requester | null,
  ) {
    const { registration, pending } = selectAuthorization(provider, intent, sessionId, requester);
    if (registration.flow === 'device') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    const state = token();
    const verifier = token();
    deleteExpiredIntents.run(now());
    insertIntent.run(
      sha256Hex(state),
      sha256Hex(sessionId),
      provider,
      registration.hostId,
      registration.binding,
      JSON.stringify(pending),
      verifier,
      now() + PRE_AUTH_SESSION_TTL_MS,
    );
    return { authorizationUrl: authorizationUrl(registration, callbackUrl(provider), state, verifier) };
  }

  function recordRepositoryDenial(requester: Requester, intent: Intent, subject: string, pending?: () => boolean) {
    const denied = db.transaction(() => {
      if (pending && !pending()) return undefined;
      return store.recordRepositoryDenial(requester, intent, subject);
    }).immediate();
    if (denied) onRepositoryDenied?.(denied);
  }

  async function completeAuthorization(
    provider: AuthorizationProvider,
    sessionId: string,
    input: { state: string; code: string | null },
  ) {
    const session = getSession(sessionId);
    if (!session) throw new ApiFailure('INVALID_REQUEST');
    const pending = redeemIntent.get(sha256Hex(input.state), sha256Hex(sessionId), provider, now());
    if (!pending) throw new ApiFailure('INVALID_REQUEST');
    const intent = JSON.parse(pending.intent_json) as Intent;
    const purpose = purposeOf(intent.intent);
    const registration = registry.bound(pending.host_id, purpose, pending.registration_binding);
    if (!registration || registration.provider !== provider) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    if (input.code === null) return { redirectTo: destination[purpose] };
    const proof = await redeem({
      registration,
      callback: callbackUrl(provider),
      code: input.code,
      verifier: pending.verifier,
      target: intent.target,
    }).catch((error: unknown) => {
      if (error instanceof RepositoryAuthorizationDenied && session.user_id && getSession(sessionId)) {
        recordRepositoryDenial({ id: session.user_id }, intent, error.subject);
      }
      throw error;
    });
    return persistAuthorization(sessionId, intent, registration, proof);
  }

  function persistAuthorization(
    sessionId: string,
    intent: Intent,
    registration: Registration,
    proof: VerifiedAuthorization,
    authorize?: () => void,
  ): { redirectTo: string; sessionId?: string; connectionId?: string } {
    const session = getSession(sessionId);
    if (!session) throw new ApiFailure('AUTH_REQUIRED');
    const purpose = purposeOf(intent.intent);
    const reconnectCopilot =
      intent.intent.intent === 'reconnect_copilot' ? intent.intent.copilotAccountId : null;
    const { grantId: _grant, ...completed } = persistVerifiedAuthorization({
      session, sessionHash: sha256Hex(sessionId), purpose, reconnectCopilot,
      connectionIntent: purpose === 'repository' ? intent : null,
    }, registration, proof, authorize);
    return completed;
  }

  function persistVerifiedAuthorization(
    context: {
      session: Session; sessionHash: string; purpose: Purpose;
      connectionIntent: Intent | null; reconnectCopilot: string | null;
    },
    registration: Registration,
    proof: VerifiedAuthorization,
    authorize?: () => void,
    confirm?: (grantId: string) => void,
  ): { grantId: string; redirectTo: string; sessionId?: string; connectionId?: string } {
    const { session, sessionHash, purpose, connectionIntent, reconnectCopilot } = context;
    return withVaultCompensation(vault, (stagedVault) =>
      db.transaction(() => {
        authorize?.();
        if (!registry.bound(registration.hostId, purpose, registration.binding)) {
          throw new ApiFailure('ACCESS_DENIED');
        }
        const person = store.persistPerson(
          purpose === 'portal' ? null : session.user_id,
          registration,
          proof,
        );
        const old = grantOfRegistration.get(person.user_id, person.id, purpose, registration.binding);
        const previousAccount = reconnectCopilot
          ? getGrant(reconnectCopilot, person.user_id)
          : undefined;
        if (
          reconnectCopilot &&
          (previousAccount?.purpose !== 'copilot' ||
            previousAccount.superseded_by !== null ||
            previousAccount.identity_id !== person.id ||
            previousAccount.host_id !== registration.hostId)
        ) {
          throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
        }
        const grant = {
          id: old?.id ?? randomUUID(),
          user_id: person.user_id,
          identity_id: person.id,
          purpose,
          host_id: registration.hostId,
          registration_binding: registration.binding,
        };
        let connectedId: string | undefined;
        if (connectionIntent) {
          if (!proof.repo) throw new ApiFailure('PROVIDER_ERROR');
          if (old) connectedId = store.persistConnection(person, registration, connectionIntent, proof.repo, old.id);
        }
        const newRef = stagedVault.put(vaultBinding(grant), proof.tokens);
        stagedVault.deleteAfterCommit(old?.credential_ref);
        upsertGrant.run(
          grant.id,
          grant.user_id,
          grant.identity_id,
          grant.host_id,
          grant.purpose,
          grant.registration_binding,
          newRef,
        );
        if (purpose !== 'portal' && registration.provider === 'github') {
          grantBindings.recordVerifiedGrant({ id: person.user_id }, grant.id);
        }
        if (connectionIntent && proof.repo && !old) {
          connectedId = store.persistConnection(person, registration, connectionIntent, proof.repo, grant.id);
        }
        if (previousAccount && previousAccount.id !== grant.id) {
          supersedeGrant.run(
            grant.id,
            now(),
            previousAccount.id,
          );
          replaceDefaultAccount.run(
            grant.id,
            grant.user_id,
            previousAccount.id,
          );
          stagedVault.deleteAfterCommit(previousAccount.credential_ref);
        }
        confirm?.(grant.id);
        if (purpose !== 'portal') {
          return { grantId: grant.id, redirectTo: destination[purpose], ...(connectedId && { connectionId: connectedId }) };
        }
        deleteSession.run(sessionHash);
        // A session whose cookie got lost would never run out, and the owner would count as signed in for good.
        if (keepSignedIn) store.endSessions(person.user_id);
        return {
          grantId: grant.id,
          redirectTo: '/',
          sessionId: store.createSession(person.user_id, person.id, registration).sessionId,
        };
      }).immediate(),
    );
  }

  async function readTokens(grantId: string, requester: Requester): Promise<Tokens> {
    const grant = getGrant(grantId, requester.id);
    if (!grant) throw new ApiFailure('NOT_FOUND');
    const registration = bound(grant);
    if (!registration || grant.revoked_at !== null) throw new ApiFailure('ACCESS_DENIED');
    const prior = vault.get(grant.credential_ref, vaultBinding(grant));
    if (!prior) throw new ApiFailure('ACCESS_UNVERIFIED');
    if (prior.expiresAt === null || prior.expiresAt > now()) return prior;
    const originalBinding = registration.flow === 'device' && grant.purpose !== 'portal'
      ? grantBindings.readGrantBinding(requester, grantId) : undefined;
    if (registration.flow === 'device' && grant.purpose !== 'portal' && !originalBinding) {
      throw new ApiFailure('ACCESS_DENIED');
    }
    const expectedSubject = registration.flow === 'device'
      ? subjectOf.get(grant.identity_id, requester.id)?.subject
      : undefined;
    if (registration.flow === 'device' && !expectedSubject) throw new ApiFailure('ACCESS_UNVERIFIED');
    const key = JSON.stringify([
      requester.id, grantId, registration.binding, originalBinding?.principalFingerprint,
      grant.identity_id, grant.credential_ref,
    ]);
    const current = inFlight.get(key);
    if (current) return current;
    const rotate = async () => {
      try {
        const next = await refresh(registration, prior);
        if (registration.flow === 'device') {
          const verified = await verifyIdentity(registration, next, null);
          if (verified.subject !== expectedSubject) throw new ApiFailure('ACCESS_DENIED');
        }
        if (!bound(grant)) throw new ApiFailure('ACCESS_DENIED');
        if (originalBinding) grantBindings.assertGrantBinding(requester, originalBinding);
        return withVaultCompensation(vault, (stagedVault) => {
          const ref = stagedVault.put(vaultBinding(grant), next);
          const changed = rotateGrantCredential.run(ref, grant.id, requester.id, grant.credential_ref);
          if (changed.changes === 0) {
            throw new ApiFailure('ACCESS_UNVERIFIED');
          }
          stagedVault.deleteAfterCommit(grant.credential_ref);
          return next;
        });
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'ACCESS_DENIED') {
          const denied = db.transaction(() => {
            const changed = revokeGrant.run(now(), grant.id, grant.credential_ref);
            return changed.changes ? denyGrantAccess.all(now(), grant.id) : [];
          }).immediate();
          for (const id of denied) onRepositoryDenied?.(id);
        }
        throw error;
      } finally {
        inFlight.delete(key);
      }
    };
    const result = Promise.resolve().then(rotate);
    inFlight.set(key, result);
    return result;
  }

  const linkedAuthorization = createLinkedAuthorization({
    db, vault, registry, fetcher, now, verifyIdentity,
    isRequesterSession: (hash, requester) => store.getSessionByHash(hash)?.user_id === requester.id,
    connectionIntent(requester, connectionId) {
      const connection = getConnection(connectionId, requester.id);
      if (!connection || connection.provider !== 'github') throw new ApiFailure('NOT_FOUND');
      return {
        intent: { intent: 'reconnect', connectionId },
        target: registry.repository(connection.canonical_url, 'github').target,
        connection: { id: connection.id, generation: connection.generation },
      };
    },
    persist(requester, sessionHash, registration, proof, connectionIntent, confirm) {
      const session = store.getSessionByHash(sessionHash);
      if (!session || session.user_id !== requester.id) throw new ApiFailure('AUTH_REQUIRED');
      if (registration.purpose === 'portal') throw new ApiFailure('INVALID_REQUEST');
      return persistVerifiedAuthorization({
        session, sessionHash, purpose: registration.purpose, connectionIntent, reconnectCopilot: null,
      }, registration, proof, undefined, confirm).grantId;
    },
  });

  const identity = {
    resolveRequester(sessionId: string): Requester | null {
      const session = getSession(sessionId);
      return session?.user_id ? { id: session.user_id } : null;
    },
    csrf(sessionId: string | undefined): { csrfToken: string; sessionId?: string } {
      const session = sessionId ? getSession(sessionId) : undefined;
      return session ? { csrfToken: session.csrf_token } : store.createSession(null, null);
    },
    verifyCsrf(sessionId: string, csrf: string): boolean {
      const session = getSession(sessionId);
      return (
        !!session &&
        timingSafeEqual(Buffer.from(sha256Hex(csrf)), Buffer.from(sha256Hex(session.csrf_token)))
      );
    },
    githubHosts: registry.githubHosts,
    beginAuthorization,
    completeAuthorization,
    logout(requester: Requester, sessionId: string): void {
      if (keepSignedIn) return store.endSessions(requester.id);
      deleteOwnSession.run(
        requester.id,
        sha256Hex(sessionId),
      );
    },
    me(requester: Requester): MeDto {
      const person = portalIdentities.get(requester.id);
      if (!person) throw new ApiFailure('AUTH_REQUIRED');
      const accounts = linkedIdentities.all(requester.id);
      return {
        user: { id: requester.id, displayName: person.display_name, avatarUrl: person.avatar_url },
        accounts: accounts.map((item) => ({
          id: item.id,
          provider: item.provider,
          host: item.issuer.replace(/^portal:/, ''),
          accountLabel: item.display_name,
          avatarUrl: item.avatar_url,
        })),
      };
    },
    copilotAccounts(requester: Requester): CopilotAccountsDto {
      const rows = copilotGrants.all(requester.id);
      const selected = defaultAccount.get(requester.id);
      return {
        items: rows.map((g) => ({
          id: g.id,
          host: g.host_id,
          accountLabel: g.display_name,
          entitlement: 'unverified',
          state: g.revoked_at === null && bound(g) ? 'connected' : 'needs_auth',
        })),
        defaultAccountId: selected?.account_id ?? null,
      };
    },
    setDefaultCopilotAccount(requester: Requester, accountId: string | null): void {
      if (accountId === null) {
        clearDefaultAccount.run(requester.id);
        return;
      }
      const grant = getGrant(accountId, requester.id);
      if (grant?.purpose !== 'copilot') throw new ApiFailure('NOT_FOUND');
      if (!bound(grant) || grant.revoked_at !== null) {
        throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
      }
      setDefaultAccount.run(requester.id, accountId);
    },
  };

  async function resolveOwnerAlias(requester: Requester): Promise<OwnerAliasResolution> {
    const person = portalIdentities.get(requester.id);
    if (!person) throw new ApiFailure('AUTH_REQUIRED');
    const fallbackAlias = () =>
      sanitizeOwnerAlias(person.display_name) ?? fallbackOwnerAliasFromHash(sha256Hex(person.subject));
    if (person.login !== null) {
      const stored = sanitizeOwnerAlias(person.login);
      return stored
        ? { ownerAlias: stored, source: 'stored' }
        : { ownerAlias: fallbackAlias(), source: 'fallback' };
    }
    const grants = portalGrant.all(requester.id, person.id);
    const active = grants
      .map((grant) => ({ grant, registration: bound(grant) }))
      .find((entry): entry is { grant: Grant; registration: Registration } => entry.registration !== undefined);
    if (!active) throw new ApiFailure('ACCESS_DENIED');
    const tokens = await readTokens(active.grant.id, requester);
    const { login } = await fetchProfileLogin(active.registration, tokens.accessToken);
    if (login !== null) {
      setLogin.run(login, person.id);
      const backfilled = sanitizeOwnerAlias(login);
      return backfilled
        ? { ownerAlias: backfilled, source: 'backfilled' }
        : { ownerAlias: fallbackAlias(), source: 'fallback' };
    }
    return { ownerAlias: fallbackAlias(), source: 'fallback' };
  }

  return {
    ...identity,
    readGrant: store.readGrant,
    readTokens,
    resolveOwnerAlias,
    copilotLaunchAccount(requester: Requester, explicitId?: string) {
      const id =
        explicitId ??
        defaultAccount.get(requester.id)?.account_id;
      if (!id) return undefined;
      const grant = getGrant(id, requester.id);
      if (
        grant?.purpose !== 'copilot' ||
        grant.host_id !== GITHUB_DOTCOM_HOST ||
        grant.revoked_at !== null ||
        grant.superseded_by !== null ||
        !bound(grant)
      ) {
        return undefined;
      }
      const person = publicGitHubIdentity.get(grant.identity_id, requester.id);
      return person && { id, identityId: person.id };
    },
    async readCopilotToken(accountId: string, requester: Requester) {
      const grant = getGrant(accountId, requester.id);
      if (grant?.purpose !== 'copilot' || grant.superseded_by !== null) {
        throw new ApiFailure('NOT_FOUND');
      }
      if (grant.host_id !== GITHUB_DOTCOM_HOST) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      if (grant.revoked_at !== null || !bound(grant)) {
        throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
      }
      const tokens = await readTokens(accountId, requester);
      if (!COPILOT_USER_TOKEN_PATTERN.test(tokens.accessToken)) {
        throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
      }
      return tokens.accessToken;
    },
    selectAuthorization,
    readGrantBinding: grantBindings.readGrantBinding,
    assertGrantBinding: grantBindings.assertGrantBinding,
    beginLinkedAuthorization: linkedAuthorization.begin,
    pollLinkedAuthorization: linkedAuthorization.poll,
    cancelLinkedAuthorization: linkedAuthorization.cancel,
    persistAuthorization,
    isRequesterSession(sessionHash: string, requester: Requester): boolean {
      return store.getSessionByHash(sessionHash)?.user_id === requester.id;
    },
    hasSession: (requester: Requester) => store.hasSession(requester.id),
    recordRepositoryDenial,
    disconnectRepository: store.disconnectRepository,
    connectionGeneration: (id, requester) => getConnection(id, requester.id)?.generation,
    githubRepositoryMetadata(requester) {
      return store.listConnections(requester.id).filter(row => row.provider === 'github').map(row => ({
        id: row.id, generation: row.generation, host: row.canonical_host, repositoryId: row.provider_repo_id,
      }));
    },
    repositoryContext(connectionId: string, requester: Requester): IdentityRepositoryContext | undefined {
      const row = getConnection(connectionId, requester.id);
      if (!row?.grant_id) return undefined;
      const grant = getGrant(row.grant_id, requester.id);
      if (!grant || !bound(grant)) throw new ApiFailure('ACCESS_DENIED');
      const { target } = registry.repository(row.canonical_url, apiProvider(row.provider));
      return {
        id: row.id,
        repoId: row.repo_id,
        grantId: row.grant_id,
        generation: row.generation,
        provider: row.provider,
        repositoryId: row.provider_repo_id,
        scope: row.provider_scope,
        target,
        subject: row.subject,
        identityId: row.identity_id,
      };
    },
    markConnectionVerified: store.markConnectionVerified,
    accessCheckedAt(connectionId: string, requester: Requester): number | null {
      const row = getConnection(connectionId, requester.id);
      if (!row || row.verified_generation !== row.generation || row.denied_at !== null) return null;
      return row.access_verified_at;
    },
    connections(requester: Requester) {
      return {
        items: store.listConnections(requester.id).map((row) => {
          const grant = store.readGrant(row.id, requester);
          // Disconnect advances the binding past the denied access row. Provider denial stays in its generation.
          const disconnected = row.denied_at !== null && row.verified_generation !== null && row.verified_generation < row.generation;
          return {
            id: row.id,
            repoId: row.repo_id,
            generation: row.generation,
            name: row.name || row.canonical_url,
            provider: row.provider,
            host: row.canonical_host,
            repositoryUrl: row.canonical_url,
            accountLabel: row.display_name || row.identity_id,
            state: grant === 'denied' ? ('needs_auth' as const) : ('connected' as const),
            access: CONNECTION_ACCESS_BY_GRANT[grant],
            ...(disconnected && { disconnected: true as const }),
          };
        }),
      };
    },
    markConnectionDenied: store.markConnectionDenied,
  };
}
