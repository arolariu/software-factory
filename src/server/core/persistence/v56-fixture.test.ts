import { expect, it } from 'vitest';
import { openV56TestDb } from './test-db.test-helper.js';

it('keeps fixture writes and connection settings isolated between migration cases', () => {
  const first = openV56TestDb();
  first.pragma('foreign_keys = OFF');
  first.exec('DELETE FROM users; PRAGMA user_version = 57');
  first.close();
  const next = openV56TestDb();
  try {
    expect(next.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(next.pragma('user_version', { simple: true })).toBe(56);
    expect(next.prepare('SELECT 1 FROM users').get()).toBeDefined();
  } finally { next.close(); }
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