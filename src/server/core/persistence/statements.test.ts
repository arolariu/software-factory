import SQLite from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { checkStatements, type StatementException } from './statements.test-helper.js';

const db = new SQLite(':memory:');
db.exec(`
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT) STRICT;
  CREATE TABLE sessions (id INTEGER PRIMARY KEY, user_id TEXT REFERENCES users(id)) STRICT;
  CREATE TABLE run_activity_events (seq INTEGER PRIMARY KEY, level INTEGER, title TEXT) STRICT;
  CREATE INDEX events_by_level ON run_activity_events(level);
`);
afterAll(() => { db.close(); });

const byLevel = 'SELECT * FROM run_activity_events WHERE level = ? AND title = @title';
const check = (statements: string | string[], ...exceptions: StatementException[]) =>
  checkStatements(db, [byLevel, statements].flat(), exceptions);

it('accepts statements that use an index', () => {
  expect(check(["INSERT INTO users (id, name) VALUES (?, 'VALUES ?')", 'SELECT name FROM users'])).toEqual([]);
});

it('rejects an INSERT that relies on the order of the columns', () => {
  expect(check('INSERT INTO users VALUES (?, ?)')).toEqual(['users: name the columns of this INSERT. INSERT INTO users VALUES (?, ?)']);
  expect(check('INSERT OR IGNORE INTO users\n VALUES (?, ?)')).toHaveLength(1);
});

it('rejects a statement that does not match the schema', () => {
  expect(check('SELECT nope FROM users')).toEqual(['no such column: nope. SELECT nope FROM users']);
});

it('rejects reading all of a large table, also through an alias', () => {
  expect(check('SELECT * FROM run_activity_events e WHERE e.title = ?')).toEqual([
    'run_activity_events: this statement reads the whole table. SELECT * FROM run_activity_events e WHERE e.title = ?',
  ]);
  expect(check('SELECT count(*) FROM run_activity_events')).toHaveLength(1);
  expect(check('SELECT level FROM run_activity_events ORDER BY level LIMIT 1')).toEqual([]);
});

it('accepts a whole read with a reason, and rejects a reason that is no longer needed', () => {
  const sql = 'SELECT count(*) FROM run_activity_events';
  expect(check(sql, { sql, reason: 'Counted once.' })).toEqual([]);
  expect(check([], { sql, reason: 'Counted once.' })).toEqual([`This exception is not needed: ${sql}`]);
});

it('rejects an index that no statement uses', () => {
  expect(checkStatements(db, ['SELECT name FROM users'], [])).toEqual(['events_by_level: no statement uses this index.']);
  expect(checkStatements(db, ['SELECT name FROM users'], [{ index: 'events_by_level', reason: 'Rare.' }])).toEqual([]);
});

it('asks for an index when deleting a parent would read all of its children', () => {
  expect(check('DELETE FROM users WHERE id = ?')).toEqual([
    'sessions(user_id): deleting from users reads this whole table. Add an index.',
  ]);
  db.exec('CREATE INDEX sessions_by_user ON sessions(user_id)');
  expect(check('DELETE FROM users WHERE id = ?')).toEqual([]);
  db.exec('DROP INDEX sessions_by_user');
});