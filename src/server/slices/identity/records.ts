import { randomBytes } from 'node:crypto';
import {
  AUTHENTICATED_SESSION_TTL_MS,
  OAUTH_CALLBACK_DESTINATIONS,
  PRE_AUTH_SESSION_TTL_MS,
  SESSION_TOKEN_BYTES,
} from './constants.js';
import type { AuthorizationIntent, IdentityProvider, Purpose, RepoTarget } from './types.js';

/** Alias for {@link PRE_AUTH_SESSION_TTL_MS} (`900_000` ms). */
export const fifteenMinutes = PRE_AUTH_SESSION_TTL_MS;

/** Alias for {@link AUTHENTICATED_SESSION_TTL_MS} (`28_800_000` ms). */
export const sessionAge = AUTHENTICATED_SESSION_TTL_MS;

/** Post-authorization browser redirect paths keyed by grant purpose. */
export const destination = OAUTH_CALLBACK_DESTINATIONS;

/** Generates a 256-bit URL-safe base64 opaque token. */
export const token = (): string => randomBytes(SESSION_TOKEN_BYTES).toString('base64url');

/** Maps a wire {@link AuthorizationIntent} to its isolated security {@link Purpose}. */
export const purposeOf = (intent: AuthorizationIntent): Purpose =>
  intent.intent === 'sign_in'
    ? 'portal'
    : intent.intent === 'link_copilot' || intent.intent === 'reconnect_copilot'
      ? 'copilot'
      : 'repository';

/** Base SQL projection joining active `repo_connections` with `repositories`, `identities`, and `connection_access`. */
export const connectionQuery = `
  SELECT c.id, c.repo_id, c.identity_id, c.generation, r.canonical_host, r.provider,
         r.provider_repo_id, r.provider_scope, r.canonical_url, r.name, i.display_name, i.subject,
         a.grant_id, a.generation AS verified_generation, a.access_verified_at, a.denied_at
  FROM repo_connections c JOIN repositories r ON r.id = c.repo_id
  JOIN identities i ON i.id = c.identity_id LEFT JOIN connection_access a ON a.connection_id = c.id
  WHERE c.user_id = ? AND c.retired_at IS NULL AND r.provider <> 'local_git'`;

/** Projected SQLite row for an active repository connection and its access verification state. */
export interface Connection {
  id: string;
  repo_id: string;
  identity_id: string;
  generation: number;
  canonical_host: string;
  provider: IdentityProvider;
  provider_repo_id: string;
  provider_scope: string;
  canonical_url: string;
  name: string;
  display_name: string;
  subject: string;
  grant_id: string | null;
  verified_generation: number | null;
  access_verified_at: number | null;
  denied_at: number | null;
}

/** Row from `identities` representing a verified provider account linked to a portal user. */
export interface Person {
  id: string;
  user_id: string;
  issuer: string;
  subject: string;
  provider: IdentityProvider;
  display_name: string;
  avatar_url: string | null;
  login: string | null;
}

/** Row from `portal_sessions` representing an anonymous pre-session or authenticated owner session. */
export interface Session {
  user_id: string | null;
  identity_id: string | null;
  csrf_token: string;
  host_id: string | null;
  registration_binding: string | null;
}

/** Row from `delegated_grants` representing a purpose-bound credential grant. */
export interface Grant {
  id: string;
  host_id: string;
  purpose: Purpose;
  identity_id: string;
  user_id: string;
  registration_binding: string;
  credential_ref: string;
  revoked_at: number | null;
  superseded_by: string | null;
}

/** Persisted OAuth/device authorization intent metadata including target repository and expected generation. */
export interface Intent {
  intent: AuthorizationIntent;
  target: RepoTarget | null;
  connection: { id: string; generation: number } | null;
}

/** Consumed `oauth_intents` row returned on atomic callback state redemption. */
export interface Pending {
  host_id: string;
  registration_binding: string;
  intent_json: string;
  verifier: string;
}

/** Serializes the immutable AAD context binding a `delegated_grants` row to its vault entry. */
export const vaultBinding = (
  grant: Omit<Grant, 'credential_ref' | 'revoked_at' | 'superseded_by'>,
): string =>
  JSON.stringify([
    grant.user_id,
    grant.purpose,
    grant.host_id,
    grant.identity_id,
    grant.registration_binding,
    grant.id,
  ]);
