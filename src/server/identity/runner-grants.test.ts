import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { openCredentialVault, type CredentialVault, type Tokens } from './credentials.js';
import { createRunnerCopilotGrantStore, type RunnerCopilotGrantStore } from './runner-grants.js';

const keyMaterial = Buffer.alloc(32, 0x29);

interface Harness {
  dir: string;
  dbPath: string;
  vaultPath: string;
  db: SQLite.Database;
  vault: CredentialVault;
  grants: RunnerCopilotGrantStore;
  now: () => number;
  setNow: (value: number) => void;
  vaultIds: () => string[];
}

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-runner-grants-'));
  const dbPath = join(dir, 'factory.sqlite');
  const vaultPath = join(dir, 'credentials.sqlite');
  const db = openDatabase(dbPath);
  migrate(db);
  db.exec(`
    INSERT INTO users (id) VALUES ('u1'), ('u2');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('id-1', 'u1', 'github', 'github.com', '42', 'Owner'),
           ('id-2', 'u2', 'github', 'github.com', '99', 'Other');
    INSERT INTO runners (
      id, user_id, public_key, name, platform, arch, version, protocol_version,
      state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
      link_path, connected_at, last_heartbeat_at, created_at, updated_at, unpaired_at
    ) VALUES
      ('runner-1', 'u1', 'pk-1', 'Box 1', 'linux', 'x64', '0.1.0', 1, 'needs_copilot', 1, 1, 0, 0, 0, NULL, NULL, NULL, 1000, 1000, NULL),
      ('runner-2', 'u1', 'pk-2', 'Box 2', 'macos', 'arm64', '0.1.0', 1, 'needs_copilot', 0, 1, 0, 0, 0, NULL, NULL, NULL, 1000, 1000, NULL),
      ('runner-3', 'u2', 'pk-3', 'Box 3', 'windows', 'x64', '0.1.0', 1, 'needs_copilot', 1, 1, 0, 0, 0, NULL, NULL, NULL, 1000, 1000, NULL);
  `);
  const vault = openCredentialVault(vaultPath, keyMaterial);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const setNow = (value: number) => { clock = value; };
  const grants = createRunnerCopilotGrantStore(db, vault, now);
  const vaultIds = () => {
    const reader = openDatabase(vaultPath);
    try {
      return reader.prepare<[], { id: string }>('SELECT id FROM credential_entries ORDER BY id').all().map((r) => r.id);
    } finally {
      reader.close();
    }
  };
  return { dir, dbPath, vaultPath, db, vault, grants, now, setNow, vaultIds };
}

describe('createRunnerCopilotGrantStore', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    h.vault.close();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('prepareUpsert writes vault-first, binds AAD, compensates on rollback, and deletes replaced ref post-commit', () => {
    expect(h.grants.getState('runner-1')).toBeNull();
    expect(h.grants.listStatesForUser('u1').size).toBe(0);

    const tokens1: Tokens = {
      accessToken: 'ghu_grant_secret_one',
      refreshToken: 'ghr_grant_refresh_one',
      expiresAt: h.now() + 3_600_000,
    };

    // Vault-first write happens before transaction, and compensate() removes it on rollback
    const failedUpsert = h.grants.prepareUpsert({
      runnerId: 'runner-1',
      userId: 'u1',
      identityId: 'missing-identity',
      hostId: 'github.com',
      registrationBinding: 'reg-1',
      tokens: tokens1,
    });
    expect(h.vaultIds()).toHaveLength(1);
    try {
      h.db.transaction(() => {
        failedUpsert.applyInTransaction(h.now());
      }).immediate();
      throw new Error('expected FK failure');
    } catch (error) {
      expect(String(error)).toMatch(/FOREIGN KEY/);
      failedUpsert.compensate();
    }
    expect(h.vaultIds()).toEqual([]);
    expect(h.grants.getState('runner-1')).toBeNull();

    // Successful first upsert (also tests default timestamp from now())
    const upsert1 = h.grants.prepareUpsert({
      runnerId: 'runner-1',
      userId: 'u1',
      identityId: 'id-1',
      hostId: 'github.com',
      registrationBinding: 'reg-1',
      tokens: tokens1,
    });
    expect(h.vaultIds()).toHaveLength(1);
    h.db.transaction(() => {
      upsert1.applyInTransaction();
    }).immediate();
    upsert1.cleanupAfterCommit();

    const firstRefs = h.vaultIds();
    expect(firstRefs).toHaveLength(1);
    expect(h.grants.getState('runner-1')).toBe('active');

    // Verify exact AAD binding matches spec
    const row = h.db.prepare<[string], { id: string; credential_ref: string; revoked_at: number | null }>(
      'SELECT id, credential_ref, revoked_at FROM runner_copilot_grants WHERE runner_id = ?',
    ).get('runner-1')!;
    expect(row.revoked_at).toBeNull();
    const expectedBinding = JSON.stringify(['u1', 'runner_copilot', 'github.com', 'id-1', 'reg-1', row.id]);
    expect(h.vault.get<Tokens>(row.credential_ref, expectedBinding)).toEqual(tokens1);

    // Replace existing grant -> prior ref stays until cleanupAfterCommit(), then is removed
    h.db.prepare("UPDATE runner_copilot_grants SET state = 'needs_reauth' WHERE runner_id = ?").run('runner-1');
    expect(h.grants.getState('runner-1')).toBe('needs_reauth');

    const tokens2: Tokens = {
      accessToken: 'ghu_grant_secret_two',
      refreshToken: 'ghr_grant_refresh_two',
      expiresAt: h.now() + 7_200_000,
    };
    const upsert2 = h.grants.prepareUpsert({
      runnerId: 'runner-1',
      userId: 'u1',
      identityId: 'id-1',
      hostId: 'github.com',
      registrationBinding: 'reg-2',
      tokens: tokens2,
    });
    expect(h.vaultIds()).toHaveLength(2);

    h.setNow(h.now() + 1_000);
    h.db.transaction(() => {
      upsert2.applyInTransaction(h.now());
    }).immediate();
    expect(h.vaultIds()).toHaveLength(2);
    upsert2.cleanupAfterCommit();

    const secondRefs = h.vaultIds();
    expect(secondRefs).toHaveLength(1);
    expect(secondRefs[0]).not.toBe(firstRefs[0]);
    expect(h.grants.getState('runner-1')).toBe('active');

    // Raw tokens never touch factory.sqlite
    h.db.pragma('wal_checkpoint(TRUNCATE)');
    const rawDb = readFileSync(h.dbPath).toString('utf8');
    expect(rawDb).not.toContain('ghu_grant_secret_one');
    expect(rawDb).not.toContain('ghr_grant_refresh_one');
    expect(rawDb).not.toContain('ghu_grant_secret_two');
    expect(rawDb).not.toContain('ghr_grant_refresh_two');
  });

  it('prepareRevoke reads priorTokens before transaction, revokes in transaction, deletes vault ref post-commit, and scopes listStatesForUser', () => {
    // Revoking runner without a grant returns null priorTokens and is a safe no-op
    const emptyRevoke = h.grants.prepareRevoke('runner-1');
    expect(emptyRevoke.priorTokens).toBeNull();
    h.db.transaction(() => {
      emptyRevoke.applyInTransaction();
    }).immediate();
    emptyRevoke.cleanupAfterCommit();
    expect(h.grants.getState('runner-1')).toBeNull();

    const tokens1: Tokens = {
      accessToken: 'ghu_r1_access',
      refreshToken: 'ghr_r1_refresh',
      expiresAt: h.now() + 3_600_000,
    };
    const tokens2: Tokens = {
      accessToken: 'ghu_r2_access',
      refreshToken: 'ghr_r2_refresh',
      expiresAt: h.now() + 3_600_000,
    };
    const tokens3: Tokens = {
      accessToken: 'ghu_r3_access',
      refreshToken: 'ghr_r3_refresh',
      expiresAt: h.now() + 3_600_000,
    };

    for (const [runnerId, userId, identityId, tokens] of [
      ['runner-1', 'u1', 'id-1', tokens1],
      ['runner-2', 'u1', 'id-1', tokens2],
      ['runner-3', 'u2', 'id-2', tokens3],
    ] as const) {
      const u = h.grants.prepareUpsert({
        runnerId,
        userId,
        identityId,
        hostId: 'github.com',
        registrationBinding: 'reg-1',
        tokens,
      });
      h.db.transaction(() => u.applyInTransaction(h.now())).immediate();
      u.cleanupAfterCommit();
    }
    h.db.prepare("UPDATE runner_copilot_grants SET state = 'needs_reauth' WHERE runner_id = 'runner-2'").run();

    expect(h.grants.listStatesForUser('u1')).toEqual(
      new Map([
        ['runner-1', 'active'],
        ['runner-2', 'needs_reauth'],
      ]),
    );
    expect(h.grants.listStatesForUser('u2')).toEqual(new Map([['runner-3', 'active']]));
    expect(h.vaultIds()).toHaveLength(3);

    // Prepare revoke reads priorTokens BEFORE transaction
    const revoke = h.grants.prepareRevoke('runner-1');
    expect(revoke.priorTokens).toEqual(tokens1);
    expect(h.grants.getState('runner-1')).toBe('active');
    expect(h.vaultIds()).toHaveLength(3);

    const revokeAt = h.now() + 5_000;
    h.db.transaction(() => {
      revoke.applyInTransaction(revokeAt);
    }).immediate();
    expect(h.grants.getState('runner-1')).toBe('revoked');
    const revokedRow = h.db.prepare<[string], { credential_ref: string | null; revoked_at: number | null }>(
      'SELECT credential_ref, revoked_at FROM runner_copilot_grants WHERE runner_id = ?',
    ).get('runner-1')!;
    expect(revokedRow).toEqual({ credential_ref: null, revoked_at: revokeAt });
    // Vault ref deleted only after cleanupAfterCommit()
    expect(h.vaultIds()).toHaveLength(3);
    revoke.cleanupAfterCommit();
    expect(h.vaultIds()).toHaveLength(2);

    // Second prepareRevoke on already-revoked grant returns null priorTokens and preserves revoked_at
    const secondRevoke = h.grants.prepareRevoke('runner-1');
    expect(secondRevoke.priorTokens).toBeNull();
    h.db.transaction(() => {
      secondRevoke.applyInTransaction(revokeAt + 999);
    }).immediate();
    secondRevoke.cleanupAfterCommit();
    expect(
      h.db.prepare<[string], { revoked_at: number | null }>(
        'SELECT revoked_at FROM runner_copilot_grants WHERE runner_id = ?',
      ).get('runner-1')?.revoked_at,
    ).toBe(revokeAt);
  });
});
