import type SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { openTestDbAtVersion, openV56TestDb } from './test-db.test-helper.js';

const objectsOf = (db: SQLite.Database) => new Map(
  db.prepare<[], { name: string; sql: string }>("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'")
    .all().map(({ name, sql }) => [name, sql.replaceAll('\r\n', '\n')]),
);

it('is the schema the 56 migrations produce', () => {
  expect(objectsOf(openV56TestDb())).toEqual(objectsOf(openTestDbAtVersion(56)));
});

it('has a row in every table and no broken reference', () => {
  const db = openV56TestDb();
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all();
  const empty = tables.filter((name) => db.prepare(`SELECT 1 FROM "${String(name)}" LIMIT 1`).get() === undefined);
  expect(tables).toHaveLength(83);
  expect(empty).toEqual([]);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.pragma('user_version', { simple: true })).toBe(56);
});

it('has rows with equal times whose keys sort against their order of insertion', () => {
  const db = openV56TestDb();
  for (const [table, key, time] of [
    ['run_sessions', 'id', 'created_at'], ['run_effects', 'id', 'reserved_at'],
    ['run_local_turns', 'session_row_id', 'created_at'], ['mcp_tool_listings', 'id', 'listed_at'],
  ]) {
    const pairs = db.prepare(`SELECT 1 FROM ${table} a JOIN ${table} b
      ON a.rowid < b.rowid AND a.${time} = b.${time} AND a.${key} > b.${key}`).all();
    expect(pairs.length, table).toBeGreaterThan(0);
  }
});