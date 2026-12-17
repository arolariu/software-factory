import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { migrate } from '../../core/persistence/migrations.js';
import { createFactoryInstanceStore, sanitizeDeviceLabel } from './instance.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function openMigratedDb() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

it('sanitizes device labels by trimming, stripping control chars, neutralizing, bounding, and falling back', () => {
  expect(sanitizeDeviceLabel('  Alex-Desktop  ')).toBe('Alex-Desktop');
  expect(sanitizeDeviceLabel('\x00  Work\r\n\tLaptop\x1f\x7f\u0085  ')).toBe('WorkLaptop');
  expect(sanitizeDeviceLabel('dev@copilot')).toBe('dev@\u200bcopilot');
  expect(sanitizeDeviceLabel('<!--comment-->')).toBe('&lt;!--comment-->');
  expect(sanitizeDeviceLabel('&#64;copilot')).toBe('&\u200b#64;copilot');
  expect(sanitizeDeviceLabel('a'.repeat(100))).toBe('a'.repeat(64));
  expect(sanitizeDeviceLabel('@'.repeat(64)).length).toBeLessThanOrEqual(64);
  expect(sanitizeDeviceLabel('🧪'.repeat(40))).toBe('🧪'.repeat(32));
  expect(sanitizeDeviceLabel('')).toBe('Software Factory');
  expect(sanitizeDeviceLabel('   \t\r\n   ')).toBe('Software Factory');
  expect(sanitizeDeviceLabel('\x00\x07\x1b\x7f\u009f')).toBe('Software Factory');
});

it('mints a UUID v4 instanceId on first get() and falls back to Software Factory on blank or control-only hostnames', () => {
  const db1 = openMigratedDb();
  const store1 = createFactoryInstanceStore(db1, { defaultHostname: () => '  Alex-Workstation\n ', now: () => 1_700_000_000_000 });
  const first = store1.get();
  expect(first.instanceId).toMatch(uuidV4Pattern);
  expect(first.deviceLabel).toBe('Alex-Workstation');
  expect(first.createdAt).toBe(1_700_000_000_000);
  expect(first.updatedAt).toBe(1_700_000_000_000);

  const db2 = openMigratedDb();
  const store2 = createFactoryInstanceStore(db2, { defaultHostname: () => '  \x00\x07\n  ', now: () => 1_700_000_000_001 });
  expect(store2.get()).toMatchObject({
    deviceLabel: 'Software Factory',
    createdAt: 1_700_000_000_001,
    updatedAt: 1_700_000_000_001,
  });

  const db3 = openMigratedDb();
  const store3 = createFactoryInstanceStore(db3, {
    defaultHostname: () => { throw new Error('hostname unavailable'); },
    now: () => 1_700_000_000_002,
  });
  expect(store3.get().deviceLabel).toBe('Software Factory');
});

it('returns the exact same instanceId on subsequent get() calls without overwriting it', () => {
  const db = openMigratedDb();
  let tick = 100;
  const newId = vi.fn(() => `id-${tick}`);
  const store = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Original-Host',
    newId,
    now: () => ++tick,
  });

  const first = store.get();
  const second = store.get();
  expect(second).toEqual(first);
  expect(newId).toHaveBeenCalledTimes(1);

  const storeReloaded = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Different-Host',
    newId: () => 'should-not-be-used',
    now: () => 999,
  });
  expect(storeReloaded.get()).toEqual(first);
});

it('updates deviceLabel while preserving instanceId and rejects empty, control-only, or overlong labels', () => {
  const db = openMigratedDb();
  let tick = 1_000;
  const store = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Initial-Host',
    newId: () => '11111111-1111-4111-8111-111111111111',
    now: () => tick,
  });

  const initial = store.get();
  tick = 2_000;
  const updated = store.setDeviceLabel('  Alex-Laptop  ');
  expect(updated).toEqual({
    instanceId: '11111111-1111-4111-8111-111111111111',
    deviceLabel: 'Alex-Laptop',
    createdAt: 1_000,
    updatedAt: 2_000,
  });
  expect(store.get()).toEqual(updated);

  tick = 3_000;
  expect(store.setDeviceLabel('team@copilot')).toMatchObject({
    instanceId: initial.instanceId,
    deviceLabel: 'team@\u200bcopilot',
    createdAt: 1_000,
    updatedAt: 3_000,
  });

  for (const invalid of ['', '   ', '\t\r\n', '\x00\x07\x1f\x7f', 'x'.repeat(65)]) {
    let caught: unknown;
    try {
      store.setDeviceLabel(invalid);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiFailure);
    expect((caught as ApiFailure).code).toBe('INVALID_REQUEST');
  }
  expect(store.get().deviceLabel).toBe('team@\u200bcopilot');
});

it('initializes singleton row when setDeviceLabel() is called before get()', () => {
  const db = openMigratedDb();
  const store = createFactoryInstanceStore(db, {
    defaultHostname: () => 'Default-Host',
    newId: () => '22222222-2222-4222-8222-222222222222',
    now: () => 5_000,
  });
  expect(store.setDeviceLabel('Direct-Label')).toEqual({
    instanceId: '22222222-2222-4222-8222-222222222222',
    deviceLabel: 'Direct-Label',
    createdAt: 5_000,
    updatedAt: 5_000,
  });
});
