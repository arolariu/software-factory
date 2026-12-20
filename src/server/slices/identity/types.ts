import type { MaybePromise, Requester } from '../../../shared/core/types.js';
import type {
  AuthorizationIntent,
  AuthorizationProvider,
  AuthorizationStartedDto,
  CopilotAccountsDto,
  CopilotCatalogDto,
  GitHubHostsDto,
  IdentityProvider,
  MeDto,
} from '../../../shared/slices/identity/schemas.js';

export type { AuthorizationIntent, AuthorizationProvider, IdentityProvider };

export interface GrantBinding {
  grantId: string;
  registrationFingerprint: string;
  principalId: string;
  principalFingerprint: string;
}

export interface GitHubAuthorizationProfile {
  id: string;
  ownerId: string;
  generation: number;
  hostname: string;
  clientId: string;
}

export interface ProfileRegistration {
  profileId: string;
  profileGeneration: number;
  ownerId: string;
  registration: Registration;
}

/** Delegated OAuth or device-flow token bundle stored encrypted inside `credentials.sqlite`. */
export interface Tokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

/** Security boundary purpose separating portal sign-in, repository access, and Copilot SDK grants. */
export type Purpose = 'portal' | 'repository' | 'copilot';

/** Normalized repository coordinates parsed from a canonical GitHub or Azure DevOps HTTPS URL. */
export interface RepoTarget {
  host: string;
  scope: string;
  project: string | null;
  name: string;
}

/** Resolved OAuth or device-flow application registration bound to a single host and purpose. */
export interface Registration {
  id: string;
  clientId: string;
  secret?: string;
  scope?: string | undefined;
  flow?: 'device';
  hostId: string;
  issuer: string;
  provider: AuthorizationProvider;
  purpose: Purpose;
  authorizeUrl: string;
  tokenUrl: string;
  profileUrl: string;
  apiOrigin: string;
  requestedScope: string;
  binding: string;
}

/** Verified repository connection context resolved from an owner's active delegated grant. */
export interface IdentityRepositoryContext {
  id: string;
  repoId: string;
  generation: number;
  grantId: string;
  provider: IdentityProvider;
  repositoryId: string;
  scope: string;
  target: RepoTarget;
  subject: string;
  identityId: string;
}

/** Summary of a repository connection row owned by the requester before artifact-branch decoration. */
export interface IdentityConnectionSummary {
  id: string;
  repoId: string;
  generation: number;
  name: string;
  provider: IdentityProvider;
  host: string;
  repositoryUrl: string;
  accountLabel: string;
  state: 'connected' | 'needs_auth';
  access: 'checked' | 'unchecked' | 'denied';
}

/** Resolved GitHub.com Copilot account metadata eligible for launching agent sessions. */
export interface CopilotLaunchAccount {
  id: string;
  identityId: string;
  subject: string;
  credentialVersion: string;
}

/** Result of resolving the owner's sanitized GitHub login alias for artifact-branch naming. */
export interface OwnerAliasResolution {
  ownerAlias: string;
  source: 'stored' | 'backfilled' | 'fallback';
}

/**
 * Synchronous SQLite port over `portal_sessions` consumed by `settings` setup and owner-rebind
 * transactions so only the `identity` slice executes mutations on `portal_sessions`.
 */
export interface IdentitySessionPort {
  /** Returns the CSRF token for an active anonymous session or creates a fresh pre-auth session. */
  issuePreSession(sessionId?: string): { csrfToken: string; sessionId?: string };
  /** Verifies that `sessionId` and `csrfToken` match a live anonymous `portal_sessions` row. */
  validateAnonymousCsrf(sessionId: string, csrfToken: string): boolean;
  /** Extends an active anonymous `portal_sessions` row to `expiresAt`, returning `true` when updated. */
  extendAnonymousSession(sessionHash: string, now: number, expiresAt: number): boolean;
  /** Deletes sessions bound to `registrationBinding` and anonymous sessions matching `anonymousSessionHashes`. */
  revokeSessionsForRebind(
    registrationBinding: string,
    anonymousSessionHashes: readonly string[],
  ): void;
}

/** HTTP-facing port consumed by `registerIdentityRoutes` for auth, session, `/api/me`, and Copilot account endpoints. */
export interface IdentityPort {
  resolveRequester(sessionId: string): MaybePromise<Requester | null>;
  csrf(sessionId: string | undefined): MaybePromise<{ csrfToken: string; sessionId?: string }>;
  verifyCsrf(sessionId: string, token: string): MaybePromise<boolean>;
  githubHosts(): MaybePromise<GitHubHostsDto['items']>;
  me(requester: Requester): MaybePromise<MeDto>;
  beginAuthorization(
    provider: AuthorizationProvider,
    intent: AuthorizationIntent,
    sessionId: string,
    requester: Requester | null,
  ): MaybePromise<AuthorizationStartedDto>;
  completeAuthorization(
    provider: AuthorizationProvider,
    sessionId: string,
    input: { state: string; code: string | null },
  ): MaybePromise<{ redirectTo: string; sessionId?: string; connectionId?: string }>;
  logout(requester: Requester, sessionId: string): MaybePromise<void>;
  copilotAccounts(requester: Requester): MaybePromise<CopilotAccountsDto>;
  copilotCatalog?: ((requester: Requester, accountId: string) => MaybePromise<CopilotCatalogDto>) | undefined;
  setDefaultCopilotAccount(requester: Requester, accountId: string | null): MaybePromise<void>;
}
