import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDatabase } from '../../core/persistence/open.js';
import { migrate } from '../../core/persistence/migrations.js';
import { createSetupStore } from './setup.js';
import { loadOrInitializeVaultKey } from './vault-key.js';
import { openManagementRuntime } from '../../core/composition/management-runtime.js';

const proof = { provider: 'github' as const, host: 'github.com', subject: '42', registrationId: 'portal' };

it('pairs once, supersedes unspent codes, and allows only the paired session to claim ownership', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-setup-'));
  const db = openDatabase(join(root, 'db.sqlite'));
  try {
    migrate(db);
    let now = 0;
    const setup = createSetupStore(db, () => now);
    expect(setup.status()).toEqual({ state: 'unclaimed' });
    const expired = setup.issueCode();
    now = expired.expiresAt;
    expect(() => setup.pair('a', expired.code)).toThrow('SETUP_CODE_INVALID');
    const old = setup.issueCode();
    const active = setup.issueCode();
    expect(() => setup.pair('a', old.code)).toThrow('SETUP_CODE_INVALID');
    setup.pair('a', active.code);
    expect(() => setup.pair('b', active.code)).toThrow('SETUP_CODE_INVALID');
    expect(() => setup.claimOwner('b', proof)).toThrow('SETUP_CODE_INVALID');
    const another = setup.issueCode();
    setup.pair('b', another.code);
    setup.claimOwner('a', proof);
    expect(setup.status()).toEqual({ state: 'claimed' });
    expect(() => setup.claimOwner('b', proof)).toThrow('SETUP_ALREADY_CLAIMED');
    expect(() => setup.issueCode()).toThrow('SETUP_ALREADY_CLAIMED');
    expect(db.prepare('SELECT count(*) AS count FROM management_owner').get()).toEqual({ count: 1 });
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('keeps the generated vault key across restart and refuses to replace a missing or bad key', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-key-'));
  try {
    const path = join(root, 'identity-key');
    const first = loadOrInitializeVaultKey(path, false);
    expect(first).toHaveLength(32);
    expect(loadOrInitializeVaultKey(path, true)).toEqual(first);
    if (process.platform !== 'win32') {
      chmodSync(path, 0o644);
      expect(() => loadOrInitializeVaultKey(path, true)).toThrow('not a private file');
      chmodSync(path, 0o600);
    }
    writeFileSync(path, 'short');
    expect(() => loadOrInitializeVaultKey(path, true)).toThrow('Credential encryption key');
    rmSync(path);
    expect(() => loadOrInitializeVaultKey(path, true)).toThrow('Credential encryption key');
  } finally {
    rmSync(root, { recursive: true });
  }
});

it('uses supplied native key material without creating a hosted key and fails closed on a mismatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-native-key-'));
  const db = openDatabase(join(root, 'factory.sqlite'));
  try {
    migrate(db);
    const publicOrigin = 'https://factory.example';
    const first = Buffer.alloc(32, 1);
    const opened = openManagementRuntime(db, root, {
      publicOrigin, loadVaultKey: (existing) => {
        expect(existing).toBe(false);
        return first;
      },
    });
    await opened.close();
    expect(first.equals(Buffer.alloc(32))).toBe(true);

    const wrong = Buffer.alloc(32, 2);
    expect(() => openManagementRuntime(db, root, {
      publicOrigin, loadVaultKey: (existing) => {
        expect(existing).toBe(true);
        return wrong;
      },
    })).toThrow('Could not open the native credential vault');
    expect(wrong.equals(Buffer.alloc(32))).toBe(true);
    expect(existsSync(join(root, 'management-vault.key'))).toBe(false);
    await openManagementRuntime(db, root, {
      publicOrigin, loadVaultKey: () => Buffer.alloc(32, 1),
    }).close();
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('rate limits unsuccessful pairing across browser sessions and resets the window', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-pair-limit-'));
  const db = openDatabase(join(root, 'db.sqlite'));
  try {
    migrate(db);
    let now = 0;
    const setup = createSetupStore(db, () => now);
    const active = setup.issueCode();
    for (let i = 0; i < 20; i++) expect(() => setup.pair(`${i}`, 'invalid')).toThrow('SETUP_CODE_INVALID');
    expect(() => setup.pair('bound', active.code)).toThrow('RATE_LIMITED');
    now = 60_000;
    setup.pair('bound', active.code);
    expect(setup.hasClaim('bound')).toBe(true);
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});

it('grants, refreshes, extends, and rejects native setup claims across expiry and claimed states', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-native-claim-'));
  const db = openDatabase(join(root, 'db.sqlite'));
  try {
    migrate(db);
    let now = 1_000;
    const setup = createSetupStore(db, () => now);
    const { sessionId } = setup.preSession();
    if (!sessionId) throw new Error('Expected anonymous pre-session');

    // Extending without an active claim fails
    expect(() => setup.extendClaim(sessionId, now + 900_000)).toThrow('SETUP_CODE_INVALID');

    // Granting a native claim is idempotent and refreshes expiry without shrinking an extended claim
    setup.grantNativeClaim(sessionId);
    expect(setup.hasClaim(sessionId)).toBe(true);
    setup.extendClaim(sessionId, now + 1_200_000);
    now += 300_000;
    setup.grantNativeClaim(sessionId);
    now = 1_000 + 1_199_999;
    expect(setup.hasClaim(sessionId)).toBe(true);

    // Extending an expired claim or a session without an active anonymous portal_sessions row fails
    now = 1_000 + 1_200_000;
    expect(setup.hasClaim(sessionId)).toBe(false);
    expect(() => setup.extendClaim(sessionId, now + 600_000)).toThrow('SETUP_CODE_INVALID');

    setup.grantNativeClaim('orphan-session');
    expect(() => setup.extendClaim('orphan-session', now + 900_000)).toThrow('SETUP_CODE_INVALID');

    // Once claimed, both grantNativeClaim and extendClaim reject with SETUP_ALREADY_CLAIMED
    const second = setup.preSession();
    if (!second.sessionId) throw new Error('Expected second anonymous pre-session');
    setup.grantNativeClaim(second.sessionId);
    setup.claimOwner(second.sessionId, proof);
    expect(() => setup.grantNativeClaim(second.sessionId!)).toThrow('SETUP_ALREADY_CLAIMED');
    expect(() => setup.extendClaim(second.sessionId!, now + 900_000)).toThrow('SETUP_ALREADY_CLAIMED');
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});
