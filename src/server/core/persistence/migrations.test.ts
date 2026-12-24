import type SQLite from 'better-sqlite3';
import SQLiteDatabase from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  hasCurrentSchema, migrate, migrations, OLDEST_UPGRADABLE_VERSION, SCHEMA_VERSION, UpgradeTooOldError,
} from './migrations.js';
import { createSchema, describeSchema, expectedSchema } from './schema.js';
import { openV56TestDb } from './test-db.test-helper.js';

const versionOf = (db: SQLite.Database) => db.pragma('user_version', { simple: true });

function captured(work: () => void): unknown {
  try { work(); } catch (error) { return error; }
  throw new Error('Expected a failure.');
}

describe('schema', () => {
  it('gives a new and an upgraded database the same schema', () => {
    const created = new SQLiteDatabase(':memory:');
    migrate(created);
    const upgraded = openV56TestDb();
    migrate(upgraded);
    expect(describeSchema(upgraded)).toEqual(describeSchema(created));
    expect(describeSchema(created)).toEqual(expectedSchema());
    expect([versionOf(created), versionOf(upgraded)]).toEqual([SCHEMA_VERSION, SCHEMA_VERSION]);
    expect(upgraded.pragma('foreign_key_check')).toEqual([]);
    expect(upgraded.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('ignores comments, spacing and quoted names, but not text in quotes', () => {
    const describeSql = (sql: string) => {
      const db = new SQLiteDatabase(':memory:');
      db.exec(sql);
      return describeSchema(db);
    };
    const plain = describeSql("CREATE TABLE a (b TEXT CHECK (b <> 'x  y'), c TEXT)");
    expect(describeSql(`CREATE TABLE "a"(
      b TEXT -- the first one
        CHECK(b<>'x  y'), /* and */ "c" TEXT
    )`)).toEqual(plain);
    expect(describeSql("CREATE TABLE a (b TEXT CHECK (b <> 'x y'), c TEXT)")).not.toEqual(plain);
    expect(describeSql("CREATE TABLE a (b TEXT CHECK (b <> 'X  y'), c TEXT)")).not.toEqual(plain);
  });

  it('is current only at the current version with every object in place', () => {
    const db = new SQLiteDatabase(':memory:');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    db.exec('DROP TRIGGER skill_versions_immutable');
    expect(hasCurrentSchema(db)).toBe(false);
    createSchemaObject(db, 'trigger skill_versions_immutable');
    db.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
    expect(hasCurrentSchema(db)).toBe(false);
    db.close();
    expect(hasCurrentSchema(db)).toBe(false);
  });
});

function createSchemaObject(db: SQLite.Database, name: string): void {
  db.exec(expectedSchema().get(name)!);
}

describe('migrate', () => {
  it.each([1, 29, 55])('refuses v%i without changing it', (version) => {
    const db = openV56TestDb();
    db.pragma(`user_version = ${version}`);
    const before = db.serialize();
    expect(captured(() => migrate(db))).toBeInstanceOf(UpgradeTooOldError);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('refuses a database that has tables but no version', () => {
    const db = new SQLiteDatabase(':memory:');
    db.exec('CREATE TABLE users (id TEXT)');
    expect(() => migrate(db)).toThrow('The database is missing required schema objects.');
    expect(versionOf(db)).toBe(0);
  });

  it('refuses a newer database', () => {
    const db = openV56TestDb();
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => migrate(db)).toThrow('The database requires a newer image.');
    expect(versionOf(db)).toBe(SCHEMA_VERSION + 1);
  });

  it('creates nothing when creation fails halfway, and succeeds next time', () => {
    const db = new SQLiteDatabase(':memory:');
    const exec = db.exec.bind(db);
    const interrupted = vi.spyOn(db, 'exec').mockImplementation((sql) => {
      exec(sql);
      throw new Error('interrupted');
    });
    expect(() => migrate(db)).toThrow('interrupted');
    interrupted.mockRestore();
    expect([versionOf(db), describeSchema(db).size]).toEqual([0, 0]);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
  });

  it('changes nothing in a current database', () => {
    const db = new SQLiteDatabase(':memory:');
    migrate(db);
    const before = db.serialize();
    migrate(db);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('rejects a gap between migration versions', () => {
    const db = openV56TestDb();
    expect(() => migrate(db, [{ version: OLDEST_UPGRADABLE_VERSION + 2, sql: 'SELECT 1' }])).toThrow('contiguous');
    expect(migrations.map(({ version }) => version)).toEqual(migrations.map((_, index) => OLDEST_UPGRADABLE_VERSION + 1 + index));
  });

  it('keeps earlier steps when a later one fails, and rolls that one back', () => {
    const db = openV56TestDb();
    const steps = [
      { version: 57, sql: 'CREATE TABLE first (id TEXT)' },
      { version: 58, sql: 'CREATE TABLE second (id TEXT); INSERT INTO missing VALUES (1)' },
    ];
    expect(() => migrate(db, steps)).toThrow('no such table');
    expect(versionOf(db)).toBe(57);
    expect([...describeSchema(db).keys()]).toEqual(expect.arrayContaining(['table first']));
    expect(describeSchema(db).has('table second')).toBe(false);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('rejects a step that breaks a reference, also when foreign keys are off', () => {
    const db = openV56TestDb();
    db.pragma('foreign_keys = OFF');
    expect(() => migrate(db, [{ version: 57, sql: "DELETE FROM users WHERE id = 'owner'" }])).toThrow('foreign key');
    expect(versionOf(db)).toBe(56);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
  });
});

it('creates the same objects through createSchema and migrate', () => {
  const db = new SQLiteDatabase(':memory:');
  createSchema(db);
  expect(describeSchema(db)).toEqual(expectedSchema());
  expect(versionOf(db)).toBe(0);
});
