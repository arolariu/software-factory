import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { checkStatements, findStatementCalls, type StatementException } from './statements.test-helper.js';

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
  expect(check('SELECT * FROM run_activity_events AS "e" WHERE e.title = ?')).toHaveLength(1);
  expect(check('SELECT * FROM run_activity_events [e] WHERE e.title = ?')).toHaveLength(1);
  expect(check('SELECT count(*) FROM run_activity_events')).toHaveLength(1);
  expect(check('SELECT sum(level) FROM run_activity_events LIMIT 1')).toHaveLength(1);
  expect(check('SELECT level FROM run_activity_events WHERE level + 0 = ?')).toHaveLength(1);
  expect(check('SELECT level FROM run_activity_events WHERE title = ? ORDER BY level LIMIT 1')).toHaveLength(1);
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
    'sessions: deleting from users reads this whole table. Add an index.',
  ]);
});

it.each([
  ['(user_id)', 0],
  ['(user_id) WHERE user_id IS NOT NULL', 0],
  ["(user_id) WHERE user_id = 'owner'", 2],
  ['(user_id) WHERE id > 5', 2],
  ['(id, user_id)', 2],
])('decides whether an index on sessions%s helps a deletion', (definition, problems) => {
  db.exec(`CREATE INDEX sessions_by_user ON sessions${definition}`);
  try {
    expect(check('DELETE FROM users WHERE id = ?')).toHaveLength(problems);
  } finally {
    db.exec('DROP INDEX sessions_by_user');
  }
});

it('compares text as the parent does', () => {
  db.exec(`CREATE TABLE tags (name TEXT COLLATE NOCASE PRIMARY KEY) STRICT;
    CREATE TABLE tagged (id INTEGER PRIMARY KEY, tag TEXT REFERENCES tags(name)) STRICT;
    CREATE INDEX tagged_by_tag ON tagged(tag)`);
  try {
    expect(check('DELETE FROM tags WHERE name = ?')).toEqual([
      'tagged: deleting from tags reads this whole table. Add an index.',
      'tagged_by_tag: no statement uses this index.',
    ]);
  } finally {
    db.exec('DROP TABLE tagged; DROP TABLE tags');
  }
});

it('finds statements whatever the database is called, and ignores other calls', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-calls-'));
  const file = join(directory, 'store.ts');
  const types = resolve(import.meta.dirname, '../../../../node_modules/@types/better-sqlite3/index.js').replaceAll('\\', '/');
  try {
    writeFileSync(file, `import type SQLite from '${types}';
export function createStore(connection: SQLite.Database, store: { prepare(id: string): void }) {
  connection.exec('SELECT 1');
  store.prepare('id');
  /a/.exec('a');
  return connection.prepare('SELECT 1');
}`);
    expect(findStatementCalls([file]).map(({ line, owner }) => [line, owner])).toEqual([[3, 'createStore'], [6, 'createStore']]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});