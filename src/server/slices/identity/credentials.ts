import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { statSync } from 'node:fs';
import type SQLite from 'better-sqlite3';
import { openDatabase } from '../../core/persistence/open.js';
import { sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import {
  VAULT_CIPHER_ALGORITHM,
  VAULT_GCM_NONCE_BYTES,
  VAULT_KEY_BYTE_LENGTH,
  VAULT_MARKER_HMAC_DOMAIN,
  VAULT_MARKER_SALT_BYTES,
} from './constants.js';
import type { Tokens } from './types.js';

export type { Tokens };

const aad = (ref: string, binding: string) => Buffer.from(JSON.stringify([ref, binding]));

// A missing entry alone cannot distinguish a replay from a replacement vault using the same key.
function retireCredentials(vault: SQLite.Database, refs: readonly string[]) {
  vault.exec('CREATE TABLE IF NOT EXISTS credential_deletion_receipts (ref_digest TEXT PRIMARY KEY) STRICT');
  const remove = vault.prepare('DELETE FROM credential_entries WHERE id = ?');
  const record = vault.prepare('INSERT INTO credential_deletion_receipts VALUES (?)');
  const recorded = vault.prepare('SELECT 1 FROM credential_deletion_receipts WHERE ref_digest = ?');
  for (const ref of refs) {
    const digest = sha256Hex(ref);
    if (remove.run(ref).changes === 1) record.run(digest);
    else if (!recorded.get(digest)) throw new CredentialCleanupError();
  }
}

/**
 * Opens or initializes the encrypted `credentials.sqlite` vault backed by a 32-byte AES-256-GCM key,
 * verifying key affinity against `vault_marker` and binding every entry's AAD to `[ref, binding]`.
 */
export function openCredentialVault(
  path: string,
  material: Uint8Array,
  existingOnly = false,
  checks?: { live: Iterable<string>; retired: readonly string[] },
) {
  if (material.byteLength !== VAULT_KEY_BYTE_LENGTH) {
    throw new Error('Credential encryption requires a 32-byte key.');
  }
  if (existingOnly && statSync(path, { throwIfNoEntry: false })?.size === 0) {
    throw new Error('The credential vault is empty.');
  }
  const db = openDatabase(path, 'vault', { fileMustExist: existingOnly });
  const key = Buffer.from(material);
  let readEntry: SQLite.Statement<[string], { nonce: Buffer; tag: Buffer; ciphertext: Buffer }>;
  try {
    // Vault changes must survive power loss before the separate application DB can acknowledge them.
    db.pragma('synchronous = FULL');
    if (!existingOnly) {
      db.exec(`CREATE TABLE IF NOT EXISTS credential_entries (
        id TEXT PRIMARY KEY NOT NULL, nonce BLOB NOT NULL, tag BLOB NOT NULL, ciphertext BLOB NOT NULL
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS vault_marker (
        id INTEGER PRIMARY KEY CHECK (id=1), salt BLOB NOT NULL, mac BLOB NOT NULL
      )`);
    }
    // Validate the entry schema at open without scanning or decrypting any credentials.
    readEntry = db.prepare('SELECT nonce, tag, ciphertext FROM credential_entries WHERE id = ?');
    db.transaction(() => {
      const marker = db
        .prepare<[], { salt: Buffer; mac: Buffer }>('SELECT salt,mac FROM vault_marker WHERE id=1')
        .get();
      if (!marker && existingOnly) throw new Error('Missing credential vault marker.');
      const salt = marker?.salt ?? randomBytes(VAULT_MARKER_SALT_BYTES);
      const mac = createHmac('sha256', key)
        .update(VAULT_MARKER_HMAC_DOMAIN)
        .update(salt)
        .digest();
      if (!marker) {
        db.prepare('INSERT INTO vault_marker VALUES (1,?,?)').run(salt, mac);
      } else if (marker.mac.length !== mac.length || !timingSafeEqual(marker.mac, mac)) {
        throw new Error('Credential encryption key does not match the existing vault.');
      }
      if (checks) {
        const exists = db.prepare('SELECT 1 FROM credential_entries WHERE id = ?');
        for (const ref of checks.live) {
          if (!exists.get(ref)) throw new Error('A referenced credential is missing from the vault.');
        }
        if (checks.retired.length) retireCredentials(db, checks.retired);
      }
    }).immediate();
  } catch (error) {
    db.close();
    key.fill(0);
    throw error;
  }

  return {
    put(binding: string, tokens: unknown): string {
      const ref = randomUUID();
      const nonce = randomBytes(VAULT_GCM_NONCE_BYTES);
      const cipher = createCipheriv(VAULT_CIPHER_ALGORITHM, key, nonce);
      cipher.setAAD(aad(ref, binding));
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(tokens), 'utf8'),
        cipher.final(),
      ]);
      db.prepare('INSERT INTO credential_entries VALUES (?, ?, ?, ?)').run(
        ref,
        nonce,
        cipher.getAuthTag(),
        ciphertext,
      );
      return ref;
    },
    get<T = Tokens>(ref: string, binding: string): T | null {
      const row = readEntry.get(ref);
      if (!row) return null;
      const decipher = createDecipheriv(VAULT_CIPHER_ALGORITHM, key, row.nonce);
      decipher.setAAD(aad(ref, binding));
      decipher.setAuthTag(row.tag);
      return JSON.parse(
        Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8'),
      ) as T;
    },
    delete(ref: string): void {
      db.prepare('DELETE FROM credential_entries WHERE id = ?').run(ref);
    },
    close(): void {
      db.close();
      key.fill(0);
    },
  };
}

/** Encrypted credential vault instance returned by {@link openCredentialVault}. */
export type CredentialVault = ReturnType<typeof openCredentialVault>;

const restoreVault = 'If the vault is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting.';

export class CredentialCleanupError extends Error {
  static readonly recovery = `Check that both databases are writable. ${restoreVault}`;

  constructor() {
    super(`Credential cleanup failed. ${CredentialCleanupError.recovery}`);
  }
}

export class CredentialRestoreError extends Error {
  static readonly recovery = `Existing credentials require the original vault and key. ${restoreVault}`;

  constructor() {
    super(CredentialRestoreError.recovery);
  }
}

export function hasPendingCredentialCleanup(db: SQLite.Database): boolean {
  return db.prepare('SELECT 1 FROM identity_retired_credentials LIMIT 1').get() !== undefined;
}

function credentialReferences(db: SQLite.Database) {
  return db.prepare<[], { ref: string; live: number }>(`
    SELECT credential_ref AS ref, revoked_at IS NULL AND superseded_by IS NULL AS live FROM delegated_grants
    UNION ALL SELECT credential_ref, 1 FROM management_flows WHERE credential_ref IS NOT NULL
    UNION ALL SELECT credential_ref, state = 'pending' FROM identity_linked_flows WHERE credential_ref IS NOT NULL
    UNION ALL SELECT cleanup_ref, 0 FROM identity_linked_flows WHERE cleanup_ref IS NOT NULL
    UNION ALL SELECT vault_ref, 1 FROM mcp_server_secrets
  `);
}

function* liveCredentialRefs(references: ReturnType<typeof credentialReferences>) {
  // A completed flow can still be acknowledging an already deleted entry.
  for (const { ref, live } of references.iterate()) if (live) yield ref;
}

/** Check after migration under the instance lock, before publishing a key or starting without a vault. */
export function assertCanStartWithoutVault(db: SQLite.Database): void {
  if (hasPendingCredentialCleanup(db)) throw new CredentialCleanupError();
  if (credentialReferences(db).get()) throw new CredentialRestoreError();
}

export function openApplicationVault(db: SQLite.Database, path: string, material: Uint8Array): CredentialVault {
  const retired = db.prepare<[], string>('SELECT credential_ref FROM identity_retired_credentials').pluck().all();
  const references = credentialReferences(db);
  if (!retired.length && !references.get()) return openCredentialVault(path, material);
  let vault: CredentialVault | undefined;
  try {
    vault = openCredentialVault(path, material, true, { live: liveCredentialRefs(references), retired });
    // The deletions and their receipts have committed together before this separate acknowledgement.
    if (retired.length) {
      const acknowledge = db.prepare('DELETE FROM identity_retired_credentials WHERE credential_ref = ?');
      for (const ref of retired) {
        if (acknowledge.run(ref).changes !== 1) throw new CredentialCleanupError();
      }
    }
    return vault;
  } catch (error) {
    logEvent('error', retired.length ? 'CREDENTIAL_CLEANUP_FAILED' : 'VAULT_ERROR', {}, error);
    vault?.close();
    throw retired.length ? new CredentialCleanupError() : new CredentialRestoreError();
  }
}

/** Transaction staging handle passed to {@link withVaultCompensation} callbacks. */
export interface StagedVaultScope {
  /** Writes `tokens` to the vault and schedules compensation deletion if the enclosing callback throws. */
  put(binding: string, tokens: unknown): string;
  /** Marks a superseded vault `ref` for deletion only after the enclosing callback completes without throwing. */
  deleteAfterCommit(ref: string | null | undefined): void;
}

/**
 * Coordinates vault writes with a synchronous SQLite transaction: any secrets written via `stage.put`
 * are deleted from `vault` if `run` throws, while replaced refs queued via `stage.deleteAfterCommit`
 * are purged only after `run` commits cleanly.
 */
export function withVaultCompensation<T>(
  vault: Pick<CredentialVault, 'put' | 'delete'>,
  run: (stage: StagedVaultScope) => T,
): T {
  const writtenRefs: string[] = [];
  const obsoleteRefs: string[] = [];
  let result: T;
  try {
    result = run({
      put(binding, tokens) {
        const ref = vault.put(binding, tokens);
        writtenRefs.push(ref);
        return ref;
      },
      deleteAfterCommit(ref) {
        if (ref) obsoleteRefs.push(ref);
      },
    });
  } catch (error) {
    for (const ref of writtenRefs) {
      vault.delete(ref);
    }
    throw error;
  }
  for (const ref of obsoleteRefs) {
    vault.delete(ref);
  }
  return result;
}
