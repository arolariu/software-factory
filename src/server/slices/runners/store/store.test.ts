import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiFailure } from '../../../core/http/problems.js';
import { openCredentialVault, type CredentialVault, type Tokens } from '../../identity/credentials.js';
import { openMigratedFileTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { openDatabase } from '../../../core/persistence/open.js';
import { createByocStore, createRunnersPersistence, normalizeToolAuditEntry, type ByocStore } from './store.js';

const keyMaterial = Buffer.alloc(32, 0x42);

interface Harness {
  dir: string;
  dbPath: string;
  vaultPath: string;
  db: SQLite.Database;
  vault: CredentialVault;
  store: ByocStore;
  now: () => number;
  setNow: (value: number) => void;
  vaultIds: () => string[];
}

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'factory-byoc-store-'));
  const dbPath = join(dir, 'factory.sqlite');
  const vaultPath = join(dir, 'credentials.sqlite');
  const db = openMigratedFileTestDb(dbPath);
  db.exec(`
    INSERT INTO users (id) VALUES ('u1'), ('u2');
    INSERT INTO identities (id, user_id, provider, issuer, subject, display_name)
    VALUES ('id-1', 'u1', 'github', 'github.com', '42', 'Owner');
  `);
  const vault = openCredentialVault(vaultPath, keyMaterial);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const setNow = (value: number) => { clock = value; };
  const store = createByocStore(db, vault, now);
  const vaultIds = () => {
    const reader = openDatabase(vaultPath);
    try {
      return reader.prepare<[], { id: string }>('SELECT id FROM credential_entries ORDER BY id').all().map((r) => r.id);
    } finally {
      reader.close();
    }
  };
  return { dir, dbPath, vaultPath, db, vault, store, now, setNow, vaultIds };
}

function expectApiFailure(fn: () => unknown, code: ApiFailure['code']) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ApiFailure);
  expect((caught as ApiFailure).code).toBe(code);
}

describe('BYOC store', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
  });

  afterEach(() => {
    h.vault.close();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('ensureGatewayKey creates once in vault, reuses on repeat, never leaks hex key into factory.sqlite, and compensates on SQLite failure', () => {
    expect(h.store.getSettings()).toEqual({
      version: 0,
      gatewayKeyRef: null,
      gatewayPort: null,
      relayMode: 'none',
      relayUrl: null,
      accountSessionLimit: 3,
      updatedAt: 0,
    });

    const first = h.store.ensureGatewayKey();
    expect(first.secretHex).toMatch(/^[0-9a-f]{64}$/);
    expect(first.keyRef).toBeTruthy();

    const second = h.store.ensureGatewayKey();
    expect(second).toEqual(first);
    expect(h.vaultIds()).toEqual([first.keyRef]);

    const settings = h.store.getSettings();
    expect(settings.gatewayKeyRef).toBe(first.keyRef);
    expect(settings.updatedAt).toBe(h.now());

    // Raw gateway secret key must never appear anywhere in factory.sqlite
    h.db.pragma('wal_checkpoint(TRUNCATE)');
    const rawDb = readFileSync(h.dbPath).toString('utf8');
    expect(rawDb).not.toContain(first.secretHex);

    // Compensates newly written vault entry on SQLite failure
    h.db.exec('DELETE FROM byoc_settings');
    h.vault.delete(first.keyRef);
    h.db.exec(`CREATE TRIGGER fail_settings_insert BEFORE INSERT ON byoc_settings
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => h.store.ensureGatewayKey()).toThrow('disk full');
    expect(h.vaultIds()).toEqual([]);

    // Compensates losing vault entry when a concurrent caller inserts gateway_key_ref first
    h.db.exec('DROP TRIGGER fail_settings_insert');
    let raced = false;
    const winnerSecretHex = 'ab'.repeat(32);
    const racingVault: CredentialVault = {
      put(binding, payload) {
        const ref = h.vault.put(binding, payload);
        if (!raced) {
          raced = true;
          const winnerRef = h.vault.put(binding, { secretHex: winnerSecretHex });
          h.db.prepare('INSERT INTO byoc_settings (singleton, version, gateway_key_ref, updated_at) VALUES (1, 0, ?, ?)')
            .run(winnerRef, h.now());
        }
        return ref;
      },
      get: (...args) => h.vault.get(...args),
      delete: (ref) => h.vault.delete(ref),
      close: () => h.vault.close(),
    };
    const racingStore = createByocStore(h.db, racingVault, h.now);
    const resolved = racingStore.ensureGatewayKey();
    expect(resolved.secretHex).toBe(winnerSecretHex);
    expect(h.vaultIds()).toEqual([resolved.keyRef]);

    // Missing vault entry for stored gateway_key_ref throws clearly
    h.vault.delete(resolved.keyRef);
    expect(() => h.store.ensureGatewayKey()).toThrow('Gateway key missing');
  });

  it('saveGatewayPort and updateSettings enforce optimistic concurrency and relay_mode CHECK constraints', () => {
    h.store.saveGatewayPort(41234);
    expect(h.store.getSettings()).toMatchObject({
      version: 0,
      gatewayPort: 41234,
      relayMode: 'none',
      relayUrl: null,
      accountSessionLimit: 3,
    });

    const updated = h.store.updateSettings({
      version: 0,
      relayMode: 'url',
      relayUrl: 'https://relay.example.com',
      accountSessionLimit: 8,
    });
    expect(updated).toMatchObject({
      version: 1,
      gatewayPort: 41234,
      relayMode: 'url',
      relayUrl: 'https://relay.example.com',
      accountSessionLimit: 8,
    });

    // Stale version throws SETTINGS_CHANGED
    expectApiFailure(
      () => h.store.updateSettings({ version: 0, relayMode: 'none', relayUrl: null }),
      'SETTINGS_CHANGED',
    );

    // relay_mode = 'url' rejects null or non-https relayUrl
    expect(() => h.store.updateSettings({ version: 1, relayMode: 'url', relayUrl: null })).toThrow(/CHECK/);
    expect(() => h.store.updateSettings({ version: 1, relayMode: 'url', relayUrl: 'http://insecure.example.com' })).toThrow(/CHECK/);
    // relay_mode <> 'url' rejects non-null relayUrl
    expect(() => h.store.updateSettings({ version: 1, relayMode: 'n0', relayUrl: 'https://relay.example.com' })).toThrow(/CHECK/);

    // Omitting accountSessionLimit preserves existing limit
    const updated2 = h.store.updateSettings({ version: 1, relayMode: 'n0', relayUrl: null });
    expect(updated2).toMatchObject({ version: 2, relayMode: 'n0', relayUrl: null, accountSessionLimit: 8 });
  });

  it('createPairing and claimPairing enforce single-use atomicity, default assignment, and expiry', () => {
    expect(h.store.hasActivePairing()).toBe(false);
    const secretHash1 = '1'.repeat(64);
    const p1 = h.store.createPairing('u1', secretHash1, h.now() + 60_000);
    expect(p1).toMatchObject({
      userId: 'u1',
      secretHash: secretHash1,
      state: 'waiting',
      runnerId: null,
    });
    expect(h.store.hasActivePairing()).toBe(true);
    expect(h.store.getPairing('u1', p1.id)).toEqual(p1);
    expect(h.store.getPairing('u2', p1.id)).toBeUndefined();

    // First runner gets isDefault = true
    const claimed1 = h.store.claimPairing({
      secretHash: secretHash1,
      publicKey: 'pk-runner-1',
      name: 'Build Box',
      platform: 'linux',
      arch: 'x64',
      version: '0.2.0',
      protocolVersion: 1,
    });
    expect(claimed1.kind).toBe('claimed');
    if (claimed1.kind !== 'claimed') throw new Error('expected claimed');
    expect(claimed1.pairingId).toBe(p1.id);
    expect(claimed1.runner).toMatchObject({
      userId: 'u1',
      publicKey: 'pk-runner-1',
      name: 'Build Box',
      platform: 'linux',
      arch: 'x64',
      version: '0.2.0',
      protocolVersion: 1,
      state: 'needs_copilot',
      isDefault: true,
      metadataRevision: 1,
      copilotGrantState: null,
    });
    expect(h.store.getPairing('u1', p1.id)).toMatchObject({ state: 'needs_copilot', runnerId: claimed1.runner.id });
    expect(h.store.hasActivePairing()).toBe(false);

    // Single-use for another key: reusing the same ticket with a different public key fails
    expect(h.store.claimPairing({
      secretHash: secretHash1,
      publicKey: 'pk-runner-other',
      name: 'Other',
      platform: 'macos',
      arch: 'arm64',
      version: '0.2.0',
      protocolVersion: 1,
    })).toEqual({ kind: 'invalid_or_expired' });

    // Idempotent recovery: same active runner key retrying its own committed ticket returns already_claimed
    const recovered = h.store.claimPairing({
      secretHash: secretHash1,
      publicKey: 'pk-runner-1',
      name: 'Build Box',
      platform: 'linux',
      arch: 'x64',
      version: '0.2.0',
      protocolVersion: 1,
    });
    expect(recovered).toEqual({
      kind: 'already_claimed',
      runner: claimed1.runner,
      pairingId: p1.id,
    });

    // Second pairing + duplicate active key does NOT consume the ticket
    const secretHash2 = '2'.repeat(64);
    const p2 = h.store.createPairing('u1', secretHash2, h.now() + 60_000);
    expect(h.store.claimPairing({
      secretHash: secretHash2,
      publicKey: 'pk-runner-1',
      name: 'Dup',
      platform: 'linux',
      arch: 'x64',
      version: '0.2.0',
      protocolVersion: 1,
    })).toEqual({ kind: 'duplicate_key' });
    expect(h.store.getPairing('u1', p2.id)?.state).toBe('waiting');

    // Second distinct runner gets isDefault = false
    const claimed2 = h.store.claimPairing({
      secretHash: secretHash2,
      publicKey: 'pk-runner-2',
      name: 'Mac Studio',
      platform: 'macos',
      arch: 'arm64',
      version: '0.2.0',
      protocolVersion: 1,
    });
    expect(claimed2.kind).toBe('claimed');
    if (claimed2.kind !== 'claimed') throw new Error('expected claimed');
    expect(claimed2.runner.isDefault).toBe(false);

    // Expired ticket is rejected and reported expired by getPairing / sweepExpiredPairings
    const secretHash3 = '3'.repeat(64);
    const p3 = h.store.createPairing('u1', secretHash3, h.now() + 1_000);
    h.setNow(h.now() + 1_000);
    expect(h.store.hasActivePairing()).toBe(false);
    expect(h.store.claimPairing({
      secretHash: secretHash3,
      publicKey: 'pk-runner-3',
      name: 'Late',
      platform: 'windows',
      arch: 'x64',
      version: '0.2.0',
      protocolVersion: 1,
    })).toEqual({ kind: 'invalid_or_expired' });
    expect(h.store.getPairing('u1', p3.id)?.state).toBe('expired');

    // cancelPairing marks active waiting pairing expired and returns false on repeat
    const p4 = h.store.createPairing('u1', '4'.repeat(64), h.now() + 60_000);
    expect(h.store.cancelPairing('u1', p4.id)).toBe(true);
    expect(h.store.getPairing('u1', p4.id)?.state).toBe('expired');
    expect(h.store.cancelPairing('u1', p4.id)).toBe(false);

    // sweepExpiredPairings returns exact count
    h.store.createPairing('u1', '5'.repeat(64), h.now() + 500);
    h.setNow(h.now() + 1_000);
    expect(h.store.sweepExpiredPairings()).toBe(1);
    expect(h.store.sweepExpiredPairings()).toBe(0);
  });

  it('unpairRunner revokes key and subsequent claimPairing with revoked publicKey returns revoked_key without consuming the fresh ticket', () => {
    const p1 = h.store.createPairing('u1', 'a'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-revoked',
      name: 'Runner One',
      platform: 'windows',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed') throw new Error('expected claimed');
    expect(c1.runner.isDefault).toBe(true);

    const unpaired = h.store.unpairRunner(c1.runner.id, 'u1');
    expect(unpaired).toBeDefined();
    expect(unpaired?.runner.state).toBe('unpaired');
    expect(unpaired?.runner.isDefault).toBe(false);
    expect(unpaired?.runner.unpairedAt).toBe(h.now());
    expect(unpaired?.runner.metadataRevision).toBe(2);
    expect(unpaired?.priorTokens).toBeNull();
    expect(unpaired?.canceledFlowCount).toBe(0);

    // Fresh valid pairing ticket
    const fresh = h.store.createPairing('u1', 'b'.repeat(64), h.now() + 60_000);
    expect(h.store.policyKeys()).toEqual({
      allowedKeys: [],
      revokedKeys: ['pk-revoked'],
      allowPairing: true,
    });

    // Revoked publicKey is rejected AND leaves the fresh ticket untouched in 'waiting'
    const attempt = h.store.claimPairing({
      secretHash: fresh.secretHash,
      publicKey: 'pk-revoked',
      name: 'Sneaky Replay',
      platform: 'windows',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    expect(attempt).toEqual({ kind: 'revoked_key' });
    expect(h.store.getPairing('u1', fresh.id)).toMatchObject({ state: 'waiting', runnerId: null });

    // A fresh key can still claim that exact untouched ticket (and becomes default since prior default was unpaired)
    const c2 = h.store.claimPairing({
      secretHash: fresh.secretHash,
      publicKey: 'pk-fresh',
      name: 'Fresh Runner',
      platform: 'linux',
      arch: 'arm64',
      version: '1.0.1',
      protocolVersion: 1,
    });
    expect(c2.kind).toBe('claimed');
    if (c2.kind !== 'claimed') throw new Error('expected claimed');
    expect(c2.runner.isDefault).toBe(true);
    expect(h.store.policyKeys()).toEqual({
      allowedKeys: ['pk-fresh'],
      revokedKeys: ['pk-revoked'],
      allowPairing: false,
    });
  });

  it('lists, queries, updates runners, and records hello and heartbeat telemetry', () => {
    const p1 = h.store.createPairing('u1', 'c'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-1',
      name: 'Alpha',
      platform: 'linux',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    h.setNow(h.now() + 10);
    const p2 = h.store.createPairing('u1', 'd'.repeat(64), h.now() + 60_000);
    const c2 = h.store.claimPairing({
      secretHash: p2.secretHash,
      publicKey: 'pk-2',
      name: 'Beta',
      platform: 'macos',
      arch: 'arm64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed' || c2.kind !== 'claimed') throw new Error('expected claimed');

    expect(h.store.listRunners('u1').map((r) => r.id)).toEqual([c1.runner.id, c2.runner.id]);
    expect(h.store.getRunner('u1', c1.runner.id)?.publicKey).toBe('pk-1');
    expect(h.store.getRunner('u2', c1.runner.id)).toBeUndefined();
    expect(h.store.getRunnerByKey('pk-2')?.id).toBe(c2.runner.id);
    expect(h.store.getRunnerByKey('missing')).toBeUndefined();

    // recordHello & recordHeartbeat (including explicit engineAvailable true/false)
    h.setNow(h.now() + 100);
    const hello = h.store.recordHello(c1.runner.id, {
      version: '1.1.0',
      platform: 'linux',
      arch: 'arm64',
      capacity: 4,
      linkPath: 'direct',
      engineAvailable: true,
    });
    expect(hello).toMatchObject({
      version: '1.1.0',
      arch: 'arm64',
      capacity: 4,
      linkPath: 'direct',
      engineAvailable: true,
      connectedAt: h.now(),
      lastHeartbeatAt: h.now(),
    });
    expect(h.store.recordHello(c1.runner.id, {
      version: '1.1.0',
      platform: 'linux',
      arch: 'arm64',
      capacity: 4,
      linkPath: 'direct',
      engineAvailable: false,
    })?.engineAvailable).toBe(false);

    h.setNow(h.now() + 50);
    const hb = h.store.recordHeartbeat(c1.runner.id, {
      capacity: 4,
      runningSessions: 2,
      parkedSessions: 1,
      linkPath: 'relay',
      engineAvailable: true,
    });
    expect(hb).toMatchObject({
      capacity: 4,
      runningSessions: 2,
      parkedSessions: 1,
      linkPath: 'relay',
      engineAvailable: true,
      lastHeartbeatAt: h.now(),
    });
    expect(h.store.recordHeartbeat(c1.runner.id, {
      capacity: 4,
      runningSessions: 2,
      parkedSessions: 1,
      linkPath: 'relay',
      engineAvailable: false,
    })?.engineAvailable).toBe(false);
    expect(h.store.recordHeartbeat(c1.runner.id, {
      capacity: 4,
      runningSessions: 2,
      parkedSessions: 1,
      linkPath: 'relay',
    })?.engineAvailable).toBe(false);
    expect(h.store.recordHello('missing', { version: '1', platform: 'linux', arch: 'x64', capacity: 1, linkPath: null })).toBeUndefined();
    expect(h.store.recordHeartbeat('missing', { capacity: 1, runningSessions: 0, parkedSessions: 0, linkPath: null })).toBeUndefined();

    // updateRunner: rename increments metadataRevision, same name does not; switching default clears prior default atomically
    const renamed = h.store.updateRunner('u1', c2.runner.id, { name: 'Beta Prime', isDefault: true });
    expect(renamed).toMatchObject({ name: 'Beta Prime', isDefault: true, metadataRevision: 2 });
    expect(h.store.getRunner('u1', c1.runner.id)?.isDefault).toBe(false);
    expect(h.store.listRunners('u1').map((r) => r.id)).toEqual([c2.runner.id, c1.runner.id]);

    const noNameChange = h.store.updateRunner('u1', c2.runner.id, { name: 'Beta Prime', isDefault: false });
    expect(noNameChange).toMatchObject({ name: 'Beta Prime', isDefault: false, metadataRevision: 2 });
    const onlyName = h.store.updateRunner('u1', c2.runner.id, { name: 'Beta Two' });
    expect(onlyName).toMatchObject({ name: 'Beta Two', isDefault: false, metadataRevision: 3 });
    const onlyDefault = h.store.updateRunner('u1', c2.runner.id, { isDefault: true });
    expect(onlyDefault).toMatchObject({ name: 'Beta Two', isDefault: true, metadataRevision: 3 });
    expect(h.store.updateRunner('u1', 'missing', { name: 'Nope' })).toBeUndefined();

    // Unpaired runner rejects updateRunner with ACTION_UNAVAILABLE and is excluded from listRunners
    h.store.unpairRunner(c1.runner.id);
    expectApiFailure(() => h.store.updateRunner('u1', c1.runner.id, { name: 'Zombie' }), 'ACTION_UNAVAILABLE');
    expect(h.store.listRunners('u1').map((r) => r.id)).toEqual([c2.runner.id]);
    expect(h.store.recordHello(c1.runner.id, { version: '1', platform: 'linux', arch: 'x64', capacity: 1, linkPath: null })).toBeUndefined();
    expect(h.store.recordHeartbeat(c1.runner.id, { capacity: 1, runningSessions: 0, parkedSessions: 0, linkPath: null })).toBeUndefined();
  });

  it('completeCopilotGrant and unpairRunner maintain vault-first writes, compensation on DB failure, and post-commit cleanup', () => {
    const p1 = h.store.createPairing('u1', 'e'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-grant',
      name: 'Grant Runner',
      platform: 'linux',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed') throw new Error('expected claimed');
    const runnerId = c1.runner.id;

    // SQLite failure during createCopilotFlow compensates vault entry
    h.db.exec(`CREATE TRIGGER fail_flow_insert BEFORE INSERT ON runner_copilot_flows
      BEGIN SELECT RAISE(ABORT, 'flow insert failed'); END`);
    expect(() => h.store.createCopilotFlow({
      id: 'flow-insert-fail',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-hash-1',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'FAIL-0000', deviceCode: 'dev-secret-fail' },
    })).toThrow('flow insert failed');
    expect(h.vaultIds()).toEqual([]);
    h.db.exec('DROP TRIGGER fail_flow_insert');

    // Create a pending Copilot flow
    const { flow: flow1, replacedTokens: replacedNone } = h.store.createCopilotFlow({
      id: 'flow-1',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-hash-1',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'ABCD-1234', deviceCode: 'dev-secret-1' },
    });
    expect(replacedNone).toBeNull();
    expect(flow1.state).toBe('pending');
    expect(flow1.credentialRef).toBeTruthy();
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-1')).toEqual(flow1);
    expect(h.store.getCopilotFlow('u2', runnerId, 'flow-1')).toBeUndefined();
    expect(h.store.getActiveCopilotFlowForRunner(runnerId)).toEqual({ flow: flow1, userCode: 'ABCD-1234' });
    expect(h.store.readRunnerCopilotFlowSecret('flow-1', flow1.credentialRef!)).toEqual({
      userCode: 'ABCD-1234',
      deviceCode: 'dev-secret-1',
    });

    // Cannot create a second active flow for the same runner from the SAME session; vault entry is compensated
    const vaultBeforeDup = h.vaultIds();
    expectApiFailure(
      () => h.store.createCopilotFlow({
        id: 'flow-dup',
        runnerId,
        userId: 'u1',
        sessionHash: 'sess-hash-1',
        expiresAt: h.now() + 60_000,
        nextPoll: h.now() + 5_000,
        intervalMs: 5_000,
        secret: { userCode: 'WXYZ-9999', deviceCode: 'dev-secret-dup' },
      }),
      'AUTH_FLOW_ACTIVE',
    );
    expect(h.vaultIds()).toEqual(vaultBeforeDup);

    // A DIFFERENT session can replace the inaccessible active flow; the old flow is cancelled and its vault ref deleted post-commit
    const { flow: flowReplaced, replacedTokens: replacedDeviceOnly } = h.store.createCopilotFlow({
      id: 'flow-replaced',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-hash-other',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'REPL-1111', deviceCode: 'dev-secret-repl' },
    });
    expect(replacedDeviceOnly).toBeNull();
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-1')).toMatchObject({ state: 'cancelled', credentialRef: null });
    expect(h.vaultIds()).toEqual([flowReplaced.credentialRef!]);

    // Checkpoint tokens on flowReplaced, then switch back to sess-hash-1 -> returns replacedTokens before deleting vault ref
    const replacedCheckpointedTokens: Tokens = {
      accessToken: 'ghu_replaced_checkpoint',
      refreshToken: 'ghr_replaced_checkpoint',
      expiresAt: h.now() + 3_600_000,
    };
    expect(h.store.checkpointCopilotFlowTokens(flowReplaced.id, {
      userCode: 'REPL-1111',
      tokens: replacedCheckpointedTokens,
    })).toBe(true);
    const { flow: flow1Active, replacedTokens } = h.store.createCopilotFlow({
      id: 'flow-1b',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-hash-1',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'ABCD-1234', deviceCode: 'dev-secret-1' },
    });
    expect(replacedTokens).toEqual(replacedCheckpointedTokens);
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-replaced')).toMatchObject({ state: 'cancelled', credentialRef: null });
    const vaultBeforePoll = h.vaultIds();
    expect(vaultBeforePoll).toEqual([flow1Active.credentialRef!]);

    // Polling & bumpCopilotFlowPoll
    expect(h.store.listDueCopilotFlows()).toEqual([]);
    h.setNow(h.now() + 5_000);
    const due = h.store.listDueCopilotFlows();
    expect(due).toHaveLength(1);
    expect(due[0]?.secret).toEqual({ userCode: 'ABCD-1234', deviceCode: 'dev-secret-1' });
    h.store.bumpCopilotFlowPoll('flow-1b', h.now() + 10_000, 10_000);
    expect(h.store.listDueCopilotFlows()).toEqual([]);

    // Cannot complete before flow is ready; vault entry is compensated
    const tokens1: Tokens = { accessToken: 'gho_secret_token_one', refreshToken: 'ghr_refresh_one', expiresAt: h.now() + 3_600_000 };
    expectApiFailure(
      () => h.store.completeCopilotGrant({
        userId: 'u1',
        runnerId,
        flowId: 'flow-1b',
        identityId: 'id-1',
        hostId: 'github.com',
        registrationBinding: 'reg-1',
        tokens: tokens1,
      }),
      'AUTH_FLOW_NOT_READY',
    );
    expect(h.vaultIds()).toEqual(vaultBeforePoll);

    // checkpointCopilotFlowTokens: DB failure compensates new vault entry; success replaces deviceCode ref post-commit and keeps state = 'pending'
    h.db.exec(`CREATE TRIGGER fail_flow_checkpoint BEFORE UPDATE OF credential_ref ON runner_copilot_flows
      BEGIN SELECT RAISE(ABORT, 'checkpoint failed'); END`);
    expect(() => h.store.checkpointCopilotFlowTokens('flow-1b', {
      userCode: 'ABCD-1234',
      tokens: tokens1,
    })).toThrow('checkpoint failed');
    expect(h.vaultIds()).toEqual(vaultBeforePoll);
    h.db.exec('DROP TRIGGER fail_flow_checkpoint');

    const deviceRefBeforeCheckpoint = flow1Active.credentialRef!;
    expect(h.store.checkpointCopilotFlowTokens('flow-1b', {
      userCode: 'ABCD-1234',
      tokens: tokens1,
    })).toBe(true);
    const checkpointedFlow = h.store.getCopilotFlow('u1', runnerId, 'flow-1b')!;
    expect(checkpointedFlow.state).toBe('pending');
    expect(checkpointedFlow.credentialRef).toBeTruthy();
    expect(checkpointedFlow.credentialRef).not.toBe(deviceRefBeforeCheckpoint);
    expect(h.vaultIds()).toEqual([checkpointedFlow.credentialRef!]);

    // listDueCopilotFlows returns the checkpointed tokens secret
    h.setNow(h.now() + 10_000);
    const dueAfterCheckpoint = h.store.listDueCopilotFlows();
    expect(dueAfterCheckpoint).toHaveLength(1);
    expect(dueAfterCheckpoint[0]?.secret).toEqual({ userCode: 'ABCD-1234', tokens: tokens1 });

    // checkpointCopilotFlowTokens returns false and cleans up throwaway vault entry for missing/non-pending flow
    expect(h.store.checkpointCopilotFlowTokens('nonexistent-flow', {
      userCode: 'ABCD-1234',
      tokens: tokens1,
    })).toBe(false);
    expect(h.vaultIds()).toEqual([checkpointedFlow.credentialRef!]);

    // DB error during markCopilotFlowReady compensates newly written vault entry
    h.db.exec(`CREATE TRIGGER fail_flow_ready BEFORE UPDATE OF state ON runner_copilot_flows
      BEGIN SELECT RAISE(ABORT, 'flow update failed'); END`);
    expect(() => h.store.markCopilotFlowReady('flow-1b', {
      userCode: 'ABCD-1234',
      tokens: tokens1,
      identity: { subject: '42', host: 'github.com' },
    })).toThrow('flow update failed');
    expect(h.vaultIds()).toEqual([checkpointedFlow.credentialRef!]);
    h.db.exec('DROP TRIGGER fail_flow_ready');

    // Mark flow ready: replaces checkpoint vault ref with ready vault ref and deletes old ref post-commit
    const pendingRef = checkpointedFlow.credentialRef!;
    expect(h.store.markCopilotFlowReady('flow-1b', {
      userCode: 'ABCD-1234',
      tokens: tokens1,
      identity: { subject: '42', host: 'github.com' },
    })).toBe(true);
    const readyFlow = h.store.getCopilotFlow('u1', runnerId, 'flow-1b')!;
    expect(readyFlow.state).toBe('ready');
    expect(readyFlow.credentialRef).toBeTruthy();
    expect(readyFlow.credentialRef).not.toBe(pendingRef);
    expect(h.vaultIds()).toEqual([readyFlow.credentialRef!]);

    // Marking an already-ready flow returns false and cleans up the throwaway vault entry
    expect(h.store.markCopilotFlowReady('flow-1b', {
      userCode: 'ABCD-1234',
      tokens: tokens1,
      identity: { subject: '42', host: 'github.com' },
    })).toBe(false);
    expect(h.vaultIds()).toEqual([readyFlow.credentialRef!]);

    // DB failure during completeCopilotGrant (invalid identity FK) compensates newly written grant vault entry
    expect(() => h.store.completeCopilotGrant({
      userId: 'u1',
      runnerId,
      flowId: 'flow-1b',
      identityId: 'missing-identity',
      hostId: 'github.com',
      registrationBinding: 'reg-1',
      tokens: tokens1,
    })).toThrow(/FOREIGN KEY/);
    expect(h.vaultIds()).toEqual([readyFlow.credentialRef!]);

    // Successful completeCopilotGrant transitions runner needs_copilot -> paired, updates pairing, cleans flow ref
    const pairedRunner = h.store.completeCopilotGrant({
      userId: 'u1',
      runnerId,
      flowId: 'flow-1b',
      identityId: 'id-1',
      hostId: 'github.com',
      registrationBinding: 'reg-1',
      tokens: tokens1,
    });
    expect(pairedRunner).toMatchObject({
      id: runnerId,
      state: 'paired',
      metadataRevision: 2,
      copilotGrantState: 'active',
    });
    expect(h.store.getPairing('u1', p1.id)?.state).toBe('paired');
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-1b')).toMatchObject({ state: 'complete', credentialRef: null });
    expect(h.store.getActiveCopilotFlowForRunner(runnerId)).toBeUndefined();
    const grant1VaultIds = h.vaultIds();
    expect(grant1VaultIds).toHaveLength(1);
    const grant1Ref = grant1VaultIds[0]!;

    // Paired runner with active grant rejects starting a new Copilot flow with ACTION_UNAVAILABLE (and compensates vault)
    expectApiFailure(
      () => h.store.createCopilotFlow({
        id: 'flow-active-grant-rejected',
        runnerId,
        userId: 'u1',
        sessionHash: 'sess-hash-2',
        expiresAt: h.now() + 60_000,
        nextPoll: h.now() + 5_000,
        intervalMs: 5_000,
        secret: { userCode: 'DENY-0001', deviceCode: 'dev-secret-deny' },
      }),
      'ACTION_UNAVAILABLE',
    );
    expect(h.vaultIds()).toEqual(grant1VaultIds);

    // Reauth flow (once grant is needs_reauth) replaces existing grant and deletes the replaced grant vault ref + flow ref post-commit
    h.db.prepare("UPDATE runner_copilot_grants SET state = 'needs_reauth' WHERE runner_id = ?").run(runnerId);
    const { flow: flow2 } = h.store.createCopilotFlow({
      id: 'flow-2',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-hash-2',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'REAU-5678', deviceCode: 'dev-secret-2' },
    });
    const tokens2: Tokens = { accessToken: 'gho_secret_token_two', refreshToken: 'ghr_refresh_two', expiresAt: h.now() + 7_200_000 };
    expect(h.store.markCopilotFlowReady(flow2.id, {
      userCode: 'REAU-5678',
      tokens: tokens2,
      identity: { subject: '42', host: 'github.com' },
    })).toBe(true);
    const reauthedRunner = h.store.completeCopilotGrant({
      userId: 'u1',
      runnerId,
      flowId: flow2.id,
      identityId: 'id-1',
      hostId: 'github.com',
      registrationBinding: 'reg-2',
      tokens: tokens2,
    });
    expect(reauthedRunner).toMatchObject({ state: 'paired', metadataRevision: 3, copilotGrantState: 'active' });
    const grant2VaultIds = h.vaultIds();
    expect(grant2VaultIds).toHaveLength(1);
    expect(grant2VaultIds[0]).not.toBe(grant1Ref);

    // Start another active reauth flow (and checkpoint tokens) before unpairing to verify unpair cancels flows, returns canceledFlowTokens, and cleans both grant & flow vault entries
    h.db.prepare("UPDATE runner_copilot_grants SET state = 'needs_reauth' WHERE runner_id = ?").run(runnerId);
    const flow3Tokens: Tokens = { accessToken: 'ghu_flow3_active', refreshToken: 'ghr_flow3_active', expiresAt: h.now() + 3_600_000 };
    h.store.createCopilotFlow({
      id: 'flow-3',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-hash-3',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'CANC-0001', deviceCode: 'dev-secret-3' },
    });
    expect(h.store.checkpointCopilotFlowTokens('flow-3', { userCode: 'CANC-0001', tokens: flow3Tokens })).toBe(true);
    expect(h.vaultIds()).toHaveLength(2);

    // Secret hygiene: tokens and device codes never appear in factory.sqlite
    h.db.pragma('wal_checkpoint(TRUNCATE)');
    const rawDb = readFileSync(h.dbPath).toString('utf8');
    expect(rawDb).not.toContain('gho_secret_token_one');
    expect(rawDb).not.toContain('gho_secret_token_two');
    expect(rawDb).not.toContain('ghr_refresh_one');
    expect(rawDb).not.toContain('ghr_refresh_two');
    expect(rawDb).not.toContain('dev-secret-1');
    expect(rawDb).not.toContain('dev-secret-3');
    expect(rawDb).not.toContain('ghr_flow3_active');

    // Wrong userId returns undefined without touching state
    expect(h.store.unpairRunner(runnerId, 'u2')).toBeUndefined();
    expect(h.store.unpairRunner('nonexistent')).toBeUndefined();

    // Unpair returns priorTokens (tokens2), canceledFlowTokens ([flow3Tokens]), cancels active flow, revokes grant, and empties vault post-commit
    const unpaired = h.store.unpairRunner(runnerId, 'u1');
    expect(unpaired).toBeDefined();
    expect(unpaired?.priorTokens).toEqual(tokens2);
    expect(unpaired?.canceledFlowCount).toBe(1);
    expect(unpaired?.canceledFlowTokens).toEqual([flow3Tokens]);
    expect(unpaired?.runner).toMatchObject({
      id: runnerId,
      state: 'unpaired',
      isDefault: false,
      metadataRevision: 4,
      copilotGrantState: 'revoked',
    });
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-3')).toMatchObject({ state: 'cancelled', credentialRef: null });
    expect(h.vaultIds()).toEqual([]);

    // Second unpair is an idempotent no-op
    const secondUnpair = h.store.unpairRunner(runnerId, 'u1');
    expect(secondUnpair).toMatchObject({ priorTokens: null, canceledFlowCount: 0, canceledFlowTokens: [] });
    expect(secondUnpair?.runner.metadataRevision).toBe(4);

    // completeCopilotGrant rejects missing or unpaired runners (and compensates vault)
    expectApiFailure(
      () => h.store.completeCopilotGrant({
        userId: 'u1',
        runnerId: 'missing',
        flowId: 'flow-3',
        identityId: 'id-1',
        hostId: 'github.com',
        registrationBinding: 'reg-2',
        tokens: tokens2,
      }),
      'NOT_FOUND',
    );
    expectApiFailure(
      () => h.store.completeCopilotGrant({
        userId: 'u1',
        runnerId,
        flowId: 'flow-3',
        identityId: 'id-1',
        hostId: 'github.com',
        registrationBinding: 'reg-2',
        tokens: tokens2,
      }),
      'ACTION_UNAVAILABLE',
    );
    expect(h.vaultIds()).toEqual([]);
  });

  it('finishCopilotFlow and sweepExpiredCopilotFlows clear credential_ref and clean up vault entries post-commit', () => {
    const p1 = h.store.createPairing('u1', 'f'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-sweep',
      name: 'Sweep Runner',
      platform: 'linux',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed') throw new Error('expected claimed');
    const runnerId = c1.runner.id;

    // finishCopilotFlow cancels and cleans vault (returns orphanedTokens when present)
    h.store.createCopilotFlow({
      id: 'flow-cancel',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-1',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'CODE-1', deviceCode: 'dev-1' },
    });
    expect(h.vaultIds()).toHaveLength(1);
    expect(h.store.finishCopilotFlow('flow-cancel', 'cancelled')).toEqual({ finished: true, orphanedTokens: null });
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-cancel')).toMatchObject({ state: 'cancelled', credentialRef: null });
    expect(h.vaultIds()).toEqual([]);
    expect(h.store.finishCopilotFlow('flow-cancel', 'failed')).toEqual({ finished: false, orphanedTokens: null });

    // finishCopilotFlow on a ready flow returns its orphanedTokens before deleting vault ref
    const cancelReadyTokens: Tokens = { accessToken: 'ghu_cancel_ready', refreshToken: 'ghr_cancel_ready', expiresAt: h.now() + 3_600_000 };
    h.store.createCopilotFlow({
      id: 'flow-cancel-ready',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-1b',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now() + 5_000,
      intervalMs: 5_000,
      secret: { userCode: 'CODE-1B', deviceCode: 'dev-1b' },
    });
    h.store.markCopilotFlowReady('flow-cancel-ready', {
      userCode: 'CODE-1B',
      tokens: cancelReadyTokens,
      identity: { subject: '42', host: 'github.com' },
    });
    expect(h.store.finishCopilotFlow('flow-cancel-ready', 'cancelled')).toEqual({
      finished: true,
      orphanedTokens: cancelReadyTokens,
    });
    expect(h.vaultIds()).toEqual([]);

    // sweepExpiredCopilotFlows expires overdue flows, returns orphanedTokens, and cleans vault
    const expiredReadyTokens: Tokens = { accessToken: 'ghu_exp_ready', refreshToken: 'ghr_exp_ready', expiresAt: h.now() + 3_600_000 };
    h.store.createCopilotFlow({
      id: 'flow-expire',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-2',
      expiresAt: h.now() + 1_000,
      nextPoll: h.now() + 500,
      intervalMs: 500,
      secret: { userCode: 'CODE-2', deviceCode: 'dev-2' },
    });
    h.store.markCopilotFlowReady('flow-expire', {
      userCode: 'CODE-2',
      tokens: expiredReadyTokens,
      identity: { subject: '42', host: 'github.com' },
    });
    expect(h.vaultIds()).toHaveLength(1);
    expect(h.store.sweepExpiredCopilotFlows()).toEqual({ count: 0, orphanedTokens: [] });
    h.setNow(h.now() + 1_000);
    // Reading flow before sweep reports expired without prematurely discarding its vault tokens
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-expire')).toMatchObject({ state: 'expired', credentialRef: null });
    expect(h.store.sweepExpiredCopilotFlows()).toEqual({ count: 1, orphanedTokens: [expiredReadyTokens] });
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-expire')).toMatchObject({ state: 'expired', credentialRef: null });
    expect(h.vaultIds()).toEqual([]);
    expect(h.store.getActiveCopilotFlowForRunner(runnerId)).toBeUndefined();

    // Creating a new flow on a runner with an expired checkpointed flow expires it and returns its replacedTokens
    const expiredReplacedTokens: Tokens = { accessToken: 'ghu_exp_rep', refreshToken: 'ghr_exp_rep', expiresAt: h.now() + 3_600_000 };
    h.store.createCopilotFlow({
      id: 'flow-exp-rep',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-exp',
      expiresAt: h.now() + 1_000,
      nextPoll: h.now() + 500,
      intervalMs: 500,
      secret: { userCode: 'EXPR-1', deviceCode: 'dev-exp-rep' },
    });
    h.store.checkpointCopilotFlowTokens('flow-exp-rep', { userCode: 'EXPR-1', tokens: expiredReplacedTokens });
    h.setNow(h.now() + 1_000);
    const { flow: afterExpired, replacedTokens: expReplaced } = h.store.createCopilotFlow({
      id: 'flow-after-exp',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-exp',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now(),
      intervalMs: 5_000,
      secret: { userCode: 'AFTR-1', deviceCode: 'dev-after' },
    });
    expect(expReplaced).toEqual(expiredReplacedTokens);
    expect(h.store.getCopilotFlow('u1', runnerId, 'flow-exp-rep')).toMatchObject({ state: 'expired', credentialRef: null });
    expect(h.store.finishCopilotFlow(afterExpired.id, 'cancelled')).toEqual({ finished: true, orphanedTokens: null });

    // Missing vault entry for an active flow is handled safely by readers
    const { flow: orphan } = h.store.createCopilotFlow({
      id: 'flow-orphan',
      runnerId,
      userId: 'u1',
      sessionHash: 'sess-3',
      expiresAt: h.now() + 60_000,
      nextPoll: h.now(),
      intervalMs: 5_000,
      secret: { userCode: 'ORPH-1', deviceCode: 'dev-orphan' },
    });
    h.vault.delete(orphan.credentialRef!);
    expect(h.store.getActiveCopilotFlowForRunner(runnerId)).toBeUndefined();
    expect(h.store.listDueCopilotFlows()).toEqual([]);
  });

  it('createCopilotFlow rejects unpaired, missing, and other-user runners without leaving vault entries', () => {
    const p1 = h.store.createPairing('u1', 'a'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-guard',
      name: 'Guard Runner',
      platform: 'linux',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed') throw new Error('expected claimed');
    const runnerId = c1.runner.id;

    // Missing runner throws NOT_FOUND and compensates vault
    expectApiFailure(
      () => h.store.createCopilotFlow({
        id: 'flow-missing-runner',
        runnerId: 'nonexistent-runner',
        userId: 'u1',
        sessionHash: 'sess-missing',
        expiresAt: h.now() + 60_000,
        nextPoll: h.now(),
        intervalMs: 5_000,
        secret: { userCode: 'MISS-0001', deviceCode: 'dev-missing' },
      }),
      'NOT_FOUND',
    );
    expect(h.vaultIds()).toEqual([]);

    // Runner owned by another user throws NOT_FOUND and compensates vault
    expectApiFailure(
      () => h.store.createCopilotFlow({
        id: 'flow-other-user',
        runnerId,
        userId: 'u2',
        sessionHash: 'sess-other',
        expiresAt: h.now() + 60_000,
        nextPoll: h.now(),
        intervalMs: 5_000,
        secret: { userCode: 'OTHR-0002', deviceCode: 'dev-other' },
      }),
      'NOT_FOUND',
    );
    expect(h.vaultIds()).toEqual([]);
    expect(h.store.getActiveCopilotFlowForRunner(runnerId)).toBeUndefined();

    // Unpaired runner throws ACTION_UNAVAILABLE and compensates vault
    h.store.unpairRunner(runnerId, 'u1');
    expectApiFailure(
      () => h.store.createCopilotFlow({
        id: 'flow-unpaired-runner',
        runnerId,
        userId: 'u1',
        sessionHash: 'sess-unpaired',
        expiresAt: h.now() + 60_000,
        nextPoll: h.now(),
        intervalMs: 5_000,
        secret: { userCode: 'UNPR-0003', deviceCode: 'dev-unpaired' },
      }),
      'ACTION_UNAVAILABLE',
    );
    expect(h.vaultIds()).toEqual([]);
    expect(h.store.getActiveCopilotFlowForRunner(runnerId)).toBeUndefined();
    expect(h.store.listDueCopilotFlows()).toEqual([]);
  });

  it('listAllRunnersForUser includes unpaired runners and publication revision tracking upserts monotonically', () => {
    h.db.exec(`
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org', '101', 'https://github.com/org/repo');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'u1', 'id-1', 1);
    `);
    const p1 = h.store.createPairing('u1', '1'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-pub-1',
      name: 'Runner 1',
      platform: 'linux',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    h.setNow(h.now() + 10);
    const p2 = h.store.createPairing('u1', '2'.repeat(64), h.now() + 60_000);
    const c2 = h.store.claimPairing({
      secretHash: p2.secretHash,
      publicKey: 'pk-pub-2',
      name: 'Runner 2',
      platform: 'macos',
      arch: 'arm64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed' || c2.kind !== 'claimed') throw new Error('expected claimed');

    h.store.unpairRunner(c1.runner.id, 'u1');

    // listRunners excludes unpaired, listAllRunnersForUser includes both
    expect(h.store.listRunners('u1').map((r) => r.id)).toEqual([c2.runner.id]);
    expect(h.store.listAllRunnersForUser('u1').map((r) => r.id)).toEqual([c1.runner.id, c2.runner.id]);
    expect(h.store.listAllRunnersForUser('u2')).toEqual([]);

    // Published revision defaults to 0 and advances monotonically
    expect(h.store.getPublishedRevision(c1.runner.id, 'conn-1')).toBe(0);
    h.store.recordPublishedRevision(c1.runner.id, 'conn-1', 3);
    expect(h.store.getPublishedRevision(c1.runner.id, 'conn-1')).toBe(3);
    h.store.recordPublishedRevision(c1.runner.id, 'conn-1', 2);
    expect(h.store.getPublishedRevision(c1.runner.id, 'conn-1')).toBe(3);
    h.store.recordPublishedRevision(c1.runner.id, 'conn-1', 5);
    expect(h.store.getPublishedRevision(c1.runner.id, 'conn-1')).toBe(5);
  });

  it('saveArtifactSnapshot and getArtifactSnapshot keep persisted (runnerId, revision) payloads immutable', () => {
    const p1 = h.store.createPairing('u1', '9'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-snap-1',
      name: 'Snap Runner',
      platform: 'linux',
      arch: 'x64',
      version: '1.0.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed') throw new Error('expected claimed');
    const runnerId = c1.runner.id;

    expect(h.store.getArtifactSnapshot(runnerId, 1)).toBeNull();

    const firstJson = JSON.stringify({ revision: 1, name: 'Snap Runner', state: 'needs_copilot' });
    const conflictingJson = JSON.stringify({ revision: 1, name: 'Tampered Name', state: 'paired' });
    const rev2Json = JSON.stringify({ revision: 2, name: 'Snap Runner', state: 'paired' });

    expect(h.store.saveArtifactSnapshot(runnerId, 1, firstJson)).toBe(firstJson);
    expect(h.store.getArtifactSnapshot(runnerId, 1)).toBe(firstJson);

    // Second write with different payload for the same (runnerId, revision) returns original immutable bytes
    expect(h.store.saveArtifactSnapshot(runnerId, 1, conflictingJson)).toBe(firstJson);
    expect(h.store.getArtifactSnapshot(runnerId, 1)).toBe(firstJson);

    // Distinct revision persists independently
    expect(h.store.saveArtifactSnapshot(runnerId, 2, rev2Json)).toBe(rev2Json);
    expect(h.store.getArtifactSnapshot(runnerId, 2)).toBe(rev2Json);

    // Schema CHECK constraints reject invalid JSON and revision < 1
    expect(() => h.store.saveArtifactSnapshot(runnerId, 3, '{not-json')).toThrow(/CHECK/);
    expect(() => h.store.saveArtifactSnapshot(runnerId, 0, firstJson)).toThrow(/CHECK/);
  });

  it('tracks engineAvailable on hello/heartbeat, copilotTokenLent flags, getRunnerById, and listActiveRunners', () => {
    const p1 = h.store.createPairing('u1', 'e'.repeat(64), h.now() + 60_000);
    const c1 = h.store.claimPairing({
      secretHash: p1.secretHash,
      publicKey: 'pk-eng-1',
      name: 'Engine Box',
      platform: 'linux',
      arch: 'x64',
      version: '0.2.0',
      protocolVersion: 1,
    });
    if (c1.kind !== 'claimed') throw new Error('expected claimed');
    const runnerId = c1.runner.id;

    expect(c1.runner.engineAvailable).toBe(false);
    expect(c1.runner.copilotTokenLent).toBe(false);
    expect(h.store.getCopilotTokenLent(runnerId)).toBe(false);
    expect(h.store.getCopilotTokenLent('missing')).toBe(false);

    const afterHello = h.store.recordHello(runnerId, {
      version: '0.2.0',
      platform: 'linux',
      arch: 'x64',
      capacity: 3,
      linkPath: 'direct',
      engineAvailable: true,
    })!;
    expect(afterHello.engineAvailable).toBe(true);

    // Heartbeat omitting engineAvailable preserves previous value
    const afterHbKeep = h.store.recordHeartbeat(runnerId, {
      capacity: 3,
      runningSessions: 1,
      parkedSessions: 0,
      linkPath: 'direct',
    })!;
    expect(afterHbKeep.engineAvailable).toBe(true);

    // Heartbeat setting engineAvailable: false flips it
    const afterHbFalse = h.store.recordHeartbeat(runnerId, {
      capacity: 3,
      runningSessions: 0,
      parkedSessions: 0,
      linkPath: 'relay',
      engineAvailable: false,
    })!;
    expect(afterHbFalse.engineAvailable).toBe(false);

    h.store.setCopilotTokenLent(runnerId, true);
    expect(h.store.getCopilotTokenLent(runnerId)).toBe(true);
    expect(h.store.getRunnerById(runnerId)?.copilotTokenLent).toBe(true);
    expect(h.store.listActiveRunners().map((r) => r.id)).toEqual([runnerId]);

    h.store.setCopilotTokenLent(runnerId, false);
    expect(h.store.getCopilotTokenLent(runnerId)).toBe(false);
  });
});


describe('createRunnersPersistence & ToolAuditSink (byoc_tool_audit)', () => {
  let h: Harness;

  beforeEach(() => {
    h = createHarness();
    h.db.exec(`
      INSERT INTO delegated_grants (id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref)
        VALUES ('grant-1', 'u1', 'id-1', 'github.com', 'portal', 'app', 'ref');
      INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
        VALUES ('repo-1', 'github', 'github.com', 'acme', '1', 'https://github.com/acme/app');
      INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
        VALUES ('conn-1', 'repo-1', 'u1', 'id-1', 1);
      INSERT INTO runners (
        id, user_id, public_key, name, platform, arch, version, protocol_version,
        state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
        created_at, updated_at
      ) VALUES ('runner-audit-1', 'u1', 'pk-audit-1', 'Audit Box', 'linux', 'x64', '0.1.0', 1, 'paired', 1, 1, 2, 0, 0, 1, 1);
      INSERT INTO runs (id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
        repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id, work_item_key,
        parent_issue_number, title, issue_url, work_mode, runner_id, planner_model, implementer_model, reviewer_model, reviewer_same_family,
        state, next_poll_at, created_at, updated_at)
        VALUES ('run-1', 'u1', 'conn-1', 'repo-1', 'id-1', 1, 'cop-1',
          'acme', 'app', '1', 'main', 'owner', '42', '1', 1, 'Test', 'https://github.com/acme/app/issues/1',
          'byoc', 'runner-audit-1', 'gpt-5', 'gpt-5', 'claude-sonnet-4', 0, 'planning', 1, 1, 1);
      INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
        VALUES ('sess-1', 'run-1', NULL, 'planner', 'byoc', 'gpt-5', 1, 1, 1);
    `);
  });

  afterEach(() => {
    h.vault.close();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });

  it('clamps and persists metadata-only entries via toolAuditSink and lists them per run', () => {
    const persistence = createRunnersPersistence({ db: h.db, vault: h.vault });
    expect(normalizeToolAuditEntry({
      id: 'a-0',
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'planner',
      serverId: '   ',
      toolName: '  ',
      outcome: 'error',
      errorCode: '   ',
      durationMs: -3.2,
      requestBytes: Number.NaN,
      responseBytes: 12.8,
      occurredAt: -1,
    })).toMatchObject({
      serverId: 'unknown',
      toolName: 'unknown',
      errorCode: null,
      durationMs: 0,
      requestBytes: 0,
      responseBytes: 12,
      occurredAt: 0,
    });
    expect(normalizeToolAuditEntry({
      id: 'a-1',
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'planner',
      serverId: 's'.repeat(200),
      toolName: 't'.repeat(300),
      outcome: 'refused',
      errorCode: 'E'.repeat(120),
      durationMs: 5,
      requestBytes: 10,
      responseBytes: 20,
      occurredAt: 100,
    })).toMatchObject({
      serverId: 's'.repeat(128),
      toolName: 't'.repeat(256),
      errorCode: 'E'.repeat(80),
    });

    persistence.toolAuditSink.record({
      id: 'audit-p1',
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'planner',
      serverId: 'srv-1',
      toolName: 'acme__lookup',
      outcome: 'ok',
      errorCode: null,
      durationMs: 19,
      requestBytes: 64,
      responseBytes: 128,
      occurredAt: 2500,
    });

    expect(persistence.audit.listToolAuditForRun('run-1')).toEqual([
      {
        id: 'audit-p1',
        runId: 'run-1',
        sessionRowId: 'sess-1',
        role: 'planner',
        serverId: 'srv-1',
        toolName: 'acme__lookup',
        outcome: 'ok',
        errorCode: null,
        durationMs: 19,
        requestBytes: 64,
        responseBytes: 128,
        occurredAt: 2500,
      },
    ]);
  });
});
