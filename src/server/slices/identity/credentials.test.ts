import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../core/persistence/open.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { openApplicationVault, openCredentialVault, withVaultCompensation } from './credentials.js';

describe('openCredentialVault and withVaultCompensation', () => {
  it('retries interrupted cleanup without touching owner credentials', () => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-retired-'));
    const path = join(directory, 'credentials.sqlite');
    const appPath = join(directory, 'factory.sqlite');
    const key = randomBytes(32);
    let db = openMigratedFileTestDb(appPath);
    let vault = openCredentialVault(path, key);
    const pending = () => db.prepare('SELECT credential_ref FROM identity_retired_credentials').pluck().all();
    try {
      const ownerRef = vault.put('owner', { fixture: 1 });
      const retiredRef = vault.put('retired', { fixture: 2 });
      const guard = openDatabase(path);
      try {
        guard.exec(`CREATE TRIGGER require_durable_delete BEFORE DELETE ON credential_entries
          WHEN (SELECT synchronous FROM pragma_synchronous) < 2
          BEGIN SELECT RAISE(ABORT, 'vault deletion is not durable'); END`);
      } finally { guard.close(); }
      db.prepare("INSERT INTO management_flows VALUES ('flow','session','pending','github.com','app','portal',NULL,'{}',?,1,1,1)").run(ownerRef);
      db.prepare('INSERT INTO identity_retired_credentials VALUES (?)').run(retiredRef);
      const absent = join(directory, 'absent.sqlite');
      expect(() => openApplicationVault(db, absent, key)).toThrow('Credential cleanup failed');
      expect(existsSync(absent)).toBe(false);
      openCredentialVault(absent, key).close();
      expect(() => openApplicationVault(db, absent, key).close()).toThrow('Credential cleanup failed');
      expect(pending()).toEqual([retiredRef]);
      db.exec(`CREATE TRIGGER interrupt_ack BEFORE DELETE ON identity_retired_credentials
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
      const exporter = new InMemoryLogRecordExporter();
      logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
      try {
        expect(() => openApplicationVault(db, path, key).close()).toThrow('Credential cleanup failed');
        const record = exporter.getFinishedLogRecords().find((event) => event.body === 'CREDENTIAL_CLEANUP_FAILED');
        expect(record?.attributes).toMatchObject({
          'error.code': 'SQLITE_CONSTRAINT_TRIGGER',
          'error.frames': expect.arrayContaining([expect.stringMatching(/credentials\.ts:/)]),
        });
        const output = JSON.stringify(record?.attributes);
        expect(output).not.toContain('interrupted');
        expect(output).not.toContain(retiredRef);
      } finally { logs.disable(); }
      expect(vault.get(retiredRef, 'retired')).toBeNull();
      expect(pending()).toEqual([retiredRef]);
      vault.close();
      db.close();
      db = openDatabase(appPath);
      db.exec('DROP TRIGGER interrupt_ack');
      vault = openApplicationVault(db, path, key);
      expect(vault.get(retiredRef, 'retired')).toBeNull();
      expect(pending()).toEqual([]);
      expect(vault.get(ownerRef, 'owner')).toEqual({ fixture: 1 });
    } finally {
      vault.close();
      db.close();
      rmSync(directory, { recursive: true });
    }
  });

  it('does not treat missing entries in a partial same-key vault as evidence of deletion', () => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-partial-'));
    const path = join(directory, 'credentials.sqlite');
    const key = randomBytes(32);
    const db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
    const vault = openCredentialVault(path, key);
    try {
      const first = vault.put('one', { fixture: 1 });
      const second = vault.put('two', { fixture: 2 });
      vault.delete(second);
      db.prepare('INSERT INTO identity_retired_credentials VALUES (?), (?)').run(first, second);
      expect(() => openApplicationVault(db, path, key).close()).toThrow('Credential cleanup failed');
      expect(vault.get(first, 'one')).toEqual({ fixture: 1 });
      expect(db.prepare('SELECT count(*) FROM identity_retired_credentials').pluck().get()).toBe(2);
    } finally {
      vault.close();
      db.close();
      rmSync(directory, { recursive: true });
    }
  });

  it('checks pending linked authorization but permits a completed vault deletion awaiting acknowledgement', () => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-flow-'));
    const path = join(directory, 'credentials.sqlite');
    const db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
    const key = randomBytes(32);
    try {
      openCredentialVault(path, key).close();
      db.exec("INSERT INTO users VALUES ('owner')");
      db.prepare(`INSERT INTO identity_linked_flows
        (id,user_id,session_hash,profile_id,profile_generation,purpose,host_id,registration_binding,
         state,credential_ref,cleanup_ref,expires_at,next_poll,interval_ms,created_at)
        VALUES ('flow','owner','session','profile',1,'repository','github.com',?,'pending','active','old',1,1,1,1)`)
        .run('a'.repeat(64));
      expect(() => openApplicationVault(db, path, key).close()).toThrow('restore both databases');
      db.exec("UPDATE identity_linked_flows SET state='failed', reason_code='AUTHORIZATION_EXPIRED'");
      openApplicationVault(db, path, key).close();
    } finally {
      db.close();
      rmSync(directory, { recursive: true });
    }
  });

  it('reads only the encrypted credential under its original key and binding', () => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-credentials-'));
    const path = join(directory, 'credentials.sqlite');
    const key = randomBytes(32);
    const value = { accessToken: 'fixture', refreshToken: null, expiresAt: null };
    try {
      expect(() => openCredentialVault(path, Buffer.alloc(31))).toThrow('32-byte key');
      const original = openCredentialVault(path, key);
      const ref = original.put('repository:account-one', value);
      original.close();
      const differentKey = randomBytes(32);
      expect(() => {
        const wrongKey = openCredentialVault(path, differentKey);
        wrongKey.close();
      }).toThrow('Credential encryption key does not match');
      const reopened = openCredentialVault(path, key);
      try {
        expect(reopened.get(ref, 'repository:account-one')).toEqual(value);
        expect(() => reopened.get(ref, 'copilot:account-one')).toThrow();
        reopened.delete(ref);
        expect(reopened.get(ref, 'repository:account-one')).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('compensates newly written vault entries on SQLite rollback and deletes replaced entries only after commit', () => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-vault-comp-'));
    const appDb = openDatabase(join(directory, 'app.sqlite'));
    const vaultPath = join(directory, 'credentials.sqlite');
    const vault = openCredentialVault(vaultPath, randomBytes(32));
    appDb.exec('CREATE TABLE grant_refs (id TEXT PRIMARY KEY NOT NULL, credential_ref TEXT NOT NULL)');

    const countVaultEntries = (): number => {
      const reader = openDatabase(vaultPath);
      try {
        return reader.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM credential_entries').get()!.n;
      } finally {
        reader.close();
      }
    };

    try {
      const initialRef = withVaultCompensation(vault, (staged) =>
        appDb.transaction(() => {
          const ref = staged.put('grant:1', { accessToken: 'v1', refreshToken: null, expiresAt: null });
          staged.deleteAfterCommit(null);
          appDb.prepare('INSERT INTO grant_refs VALUES (?, ?)').run('g1', ref);
          return ref;
        }).immediate(),
      );
      expect(countVaultEntries()).toBe(1);
      expect(vault.get(initialRef, 'grant:1')).toEqual({ accessToken: 'v1', refreshToken: null, expiresAt: null });

      // Failed SQLite transaction compensates the new vault entry and preserves initialRef
      expect(() =>
        withVaultCompensation(vault, (staged) =>
          appDb.transaction(() => {
            const doomedRef = staged.put('grant:1', { accessToken: 'v2-failed', refreshToken: null, expiresAt: null });
            staged.deleteAfterCommit(initialRef);
            appDb.prepare('INSERT INTO grant_refs VALUES (?, ?)').run('g1', doomedRef);
          }).immediate(),
        ),
      ).toThrow(/UNIQUE/);

      expect(countVaultEntries()).toBe(1);
      expect(vault.get(initialRef, 'grant:1')).toEqual({ accessToken: 'v1', refreshToken: null, expiresAt: null });

      // Successful replacement commits SQLite update and purges initialRef post-commit
      const rotatedRef = withVaultCompensation(vault, (staged) =>
        appDb.transaction(() => {
          const nextRef = staged.put('grant:1', { accessToken: 'v2-ok', refreshToken: 'r2', expiresAt: 5_000 });
          staged.deleteAfterCommit(initialRef);
          appDb.prepare('UPDATE grant_refs SET credential_ref = ? WHERE id = ?').run(nextRef, 'g1');
          return nextRef;
        }).immediate(),
      );

      expect(countVaultEntries()).toBe(1);
      expect(vault.get(initialRef, 'grant:1')).toBeNull();
      expect(vault.get(rotatedRef, 'grant:1')).toEqual({ accessToken: 'v2-ok', refreshToken: 'r2', expiresAt: 5_000 });
    } finally {
      vault.close();
      appDb.close();
      rmSync(directory, { recursive: true });
    }
  });
});
