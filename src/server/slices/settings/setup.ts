import { randomBytes } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { createIdentitySessionPort, type IdentitySessionPort } from '../identity/module.js';
import {
  ADMISSION_WINDOW_MS,
  PAIRING_CLAIM_TTL_MS,
  PAIRING_CODE_RANDOM_BYTES,
  PAIRING_MAX_ATTEMPTS_PER_MINUTE,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
} from './constants.js';
import type { VerifiedPortalAccount } from './types.js';

export type { VerifiedPortalAccount };

/** Computes the lowercase hex SHA-256 digest used to index setup claims, flows, and pairing codes. */
export const sessionHash = (value: string): string => sha256Hex(value);

/**
 * Validates and normalizes `value` as a canonical `https://` origin (or `http://localhost` / `http://127.0.0.1` loopback).
 * @throws {Error} When `value` is malformed, non-HTTPS outside loopback, or carries paths/trailing slashes.
 */
export function managementOrigin(value: string): string {
  const parsed = URL.parse(value);
  const loopback =
    parsed?.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (!parsed || (parsed.protocol !== 'https:' && !loopback) || parsed.origin !== value) {
    throw new Error('Management mode requires a canonical HTTPS public origin.');
  }
  return parsed.origin;
}

/**
 * Verifies that `db` is not a populated legacy unclaimed database and returns a bound {@link SetupStore}.
 * @throws {Error} When `users` has rows while `management_owner` is unclaimed.
 */
export function assertManagementData(
  db: SQLite.Database,
  clock: () => number = Date.now,
  sessions?: IdentitySessionPort,
) {
  const setup = createSetupStore(db, clock, sessions);
  if (!setup.owner() && db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    throw new Error('Management setup cannot claim a populated legacy instance.');
  }
  return setup;
}

/**
 * Creates the SQLite store governing first-run browser pairing codes, setup claims, and singleton owner binding.
 * Delegates all `portal_sessions` reads and mutations through `sessions` (`IdentitySessionPort`).
 */
export function createSetupStore(
  db: SQLite.Database,
  clock: () => number = Date.now,
  sessions: IdentitySessionPort = createIdentitySessionPort(db, clock),
) {
  const readOwner = db.prepare<[], VerifiedPortalAccount>(
    'SELECT provider, host, subject, registration_id AS registrationId FROM management_owner',
  );
  const owner = () => readOwner.get();
  const unclaimed = () => {
    if (owner()) throw new ApiFailure('SETUP_ALREADY_CLAIMED');
  };
  const claimExpires = db.prepare<[string, number], { expires_at: number }>(
    'SELECT expires_at FROM management_claims WHERE session_hash=? AND expires_at>?',
  );
  const deleteExpiredClaims = db.prepare('DELETE FROM management_claims WHERE expires_at<=?');
  const grantClaim = db.prepare(`INSERT INTO management_claims (session_hash,expires_at) VALUES (?,?)
    ON CONFLICT(session_hash) DO UPDATE SET expires_at=MAX(expires_at, excluded.expires_at)`);
  const extendClaimUntil = db.prepare('UPDATE management_claims SET expires_at=? WHERE session_hash=?');
  const savePairing = db.prepare('INSERT OR REPLACE INTO management_pairing (singleton,digest,expires_at) VALUES (1,?,?)');
  const clearClaims = db.prepare('DELETE FROM management_claims');
  const clearPairing = db.prepare('DELETE FROM management_pairing');
  const clearPairAttempts = db.prepare('DELETE FROM management_pair_attempts');
  const countPairAttempt = db.prepare<[number], { attempts: number }>(`INSERT INTO management_pair_attempts (singleton,window,attempts) VALUES (1,?,1)
    ON CONFLICT(singleton) DO UPDATE SET attempts=CASE WHEN window=excluded.window THEN attempts+1 ELSE 1 END,
    window=excluded.window RETURNING attempts`);
  const redeemPairing = db.prepare<[string, number], { expires_at: number }>(
    'DELETE FROM management_pairing WHERE digest=? AND expires_at>? RETURNING expires_at',
  );
  const saveClaim = db.prepare('INSERT OR REPLACE INTO management_claims (session_hash,expires_at) VALUES (?,?)');
  const insertOwner = db.prepare(
    'INSERT INTO management_owner (singleton,provider,host,subject,registration_id) VALUES (1,?,?,?,?)',
  );

  return {
    owner,
    status: () => ({ state: owner() ? ('claimed' as const) : ('unclaimed' as const) }),
    hasClaim: (sessionId: string) => claimExpires.get(sessionHash(sessionId), clock()) !== undefined,
    grantNativeClaim(sessionId: string): void {
      db.transaction(() => {
        unclaimed();
        const now = clock();
        deleteExpiredClaims.run(now);
        grantClaim.run(sessionHash(sessionId), now + PAIRING_CLAIM_TTL_MS);
      }).immediate();
    },
    extendClaim(sessionId: string, expiresAt: number): void {
      db.transaction(() => {
        unclaimed();
        const now = clock();
        const hash = sessionHash(sessionId);
        const current = claimExpires.get(hash, now);
        if (!current) throw new ApiFailure('SETUP_CODE_INVALID');
        const admittedUntil = Math.max(current.expires_at, expiresAt);
        if (!sessions.extendAnonymousSession(hash, now, admittedUntil)) {
          throw new ApiFailure('SETUP_CODE_INVALID');
        }
        extendClaimUntil.run(admittedUntil, hash);
      }).immediate();
    },
    issueCode() {
      return db.transaction(() => {
        unclaimed();
        const code = randomBytes(PAIRING_CODE_RANDOM_BYTES).toString('base64url');
        const expiresAt = clock() + PAIRING_CLAIM_TTL_MS;
        savePairing.run(sessionHash(code), expiresAt);
        clearPairAttempts.run();
        return { code, expiresAt };
      }).immediate();
    },
    pair(sessionId: string, code: string): void {
      const result = db.transaction(() => {
        unclaimed();
        const now = clock();
        const attempt = countPairAttempt.get(Math.floor(now / ADMISSION_WINDOW_MS));
        if (attempt && attempt.attempts > PAIRING_MAX_ATTEMPTS_PER_MINUTE) return 'rate';
        const match = redeemPairing.get(sessionHash(code), now);
        if (!match) return 'invalid';
        deleteExpiredClaims.run(now);
        saveClaim.run(sessionHash(sessionId), match.expires_at);
        return 'paired';
      }).immediate();
      if (result === 'rate') throw new ApiFailure('RATE_LIMITED', RATE_LIMIT_RETRY_AFTER_SECONDS);
      if (result === 'invalid') throw new ApiFailure('SETUP_CODE_INVALID');
    },
    claimOwner(sessionId: string, account: VerifiedPortalAccount): void {
      db.transaction(() => {
        unclaimed();
        if (!claimExpires.get(sessionHash(sessionId), clock())) throw new ApiFailure('SETUP_CODE_INVALID');
        insertOwner.run(account.provider, account.host, account.subject, account.registrationId);
        clearClaims.run();
        clearPairing.run();
        clearPairAttempts.run();
      }).immediate();
    },
    preSession(sessionId?: string): { csrfToken: string; sessionId?: string } {
      return sessions.issuePreSession(sessionId);
    },
    validateAnonymous(sessionId: string, csrfToken: string): boolean {
      return sessions.validateAnonymousCsrf(sessionId, csrfToken);
    },
  };
}

/** Return type of {@link createSetupStore}. */
export type SetupStore = ReturnType<typeof createSetupStore>;
