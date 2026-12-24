import type SQLite from 'better-sqlite3';
import SQLiteDatabase from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  hasCurrentSchema, migrate, migrations, OLDEST_UPGRADABLE_VERSION, SCHEMA_VERSION, UpgradeBlockedError, UpgradeTooOldError,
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

  it('changes nothing when a later step fails', () => {
    const db = openV56TestDb();
    const first = { version: 57, sql: 'CREATE TABLE first (id TEXT)' };
    const before = db.serialize();
    expect(() => migrate(db, [first, { version: 58, sql: 'CREATE TABLE second (id TEXT); INSERT INTO missing VALUES (1)' }]))
      .toThrow('no such table');
    expect(db.serialize().equals(before)).toBe(true);
    expect(captured(() => migrate(db, [first, { version: 58, sql: 'INSERT INTO users (id) VALUES (NULL)' }])))
      .toMatchObject({ constructor: UpgradeBlockedError, version: 58, table: 'users' });
    expect(db.serialize().equals(before)).toBe(true);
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

const movedLists = [
  'acceptance_checks', 'depends_on', 'closed_prs', 'status_history_json', 'agent_skills_json', 'agent_scripts_json',
];

describe('v57', () => {
  /** All rows, without generated columns. */
  const rowsOf = (db: SQLite.Database, table: string) => {
    const columns = db.prepare<[string], string>('SELECT name FROM pragma_table_info(?)').pluck().all(table);
    return db.prepare(`SELECT ${columns.join()} FROM ${table}`).all() as Record<string, unknown>[];
  };
  const ordered = [['run_sessions', 'id'], ['run_effects', 'id'], ['run_local_turns', 'session_row_id'], ['mcp_tool_listings', 'id']] as const;

  it('keeps the order of rows saved at the same time, also after VACUUM', () => {
    const db = openV56TestDb();
    const before = ordered.map(([table, key]) => db.prepare(`SELECT ${key} FROM ${table} WHERE ${key} <> 'listing-a' ORDER BY rowid`).pluck().all());
    migrate(db);
    db.exec('VACUUM');
    expect(ordered.map(([table, key]) => db.prepare(`SELECT ${key} FROM ${table} ORDER BY seq`).pluck().all())).toEqual(before);
    expect(before[0]).toEqual(['session-c', 'session-b', 'session-a']);
  });

  it('keeps every row and value it moves', () => {
    const db = openV56TestDb();
    const tables = db.prepare<[], string>("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name <> 'repo_snapshots'")
      .pluck().all();
    const before = new Map(tables.map((table) => [table, rowsOf(db, table)]));
    for (const table of ['run_pieces', 'run_local_turns']) {
      for (const row of before.get(table)!) for (const column of movedLists) delete row[column];
    }
    migrate(db);
    for (const table of tables) {
      const kept = before.get(table)!.filter((row) => row['source'] !== 'runner').map(({ source, ...row }) =>
        table === 'mcp_tool_listings' ? row : { ...row, ...(source !== undefined && { source }) });
      const after = rowsOf(db, table).map(({ seq, ...row }) => table === 'run_activity_events' ? { seq, ...row } : row);
      expect(after, table).toEqual(kept);
    }
    expect(describeSchema(db).has('table repo_snapshots')).toBe(false);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('drops listings from the removed runner', () => {
    const db = openV56TestDb();
    migrate(db);
    expect(db.prepare('SELECT id FROM mcp_tool_listings ORDER BY seq').pluck().all()).toEqual(['listing-c', 'listing-b']);
  });

  // Each listing is [id, source, listed version, accepted]. The server's address changed in version 2.
  it.each([
    ['an accepted listing that an accepted runner listing replaced', [['a', 'listed', 2, 1], ['r', 'runner', 2, 1]], []],
    ['a proposal that any later runner listing replaced', [['a', 'listed', 2, 1], ['b', 'listed', 2, 0], ['r', 'runner', 2, 0]], ['a']],
    ['nothing accepted before a runner proposal', [['a', 'listed', 2, 1], ['r', 'runner', 2, 0]], ['a']],
    ['nothing listed after the runner', [['r', 'runner', 2, 1], ['a', 'listed', 2, 1], ['b', 'listed', 2, 0]], ['a', 'b']],
    ['nothing from an earlier address', [['a', 'listed', 1, 1], ['r', 'runner', 1, 1]], ['a']],
  ] as const)('drops runner listings, and %s', (_, listings, kept) => {
    const db = openV56TestDb();
    db.exec(`DROP TRIGGER mcp_tool_listings_current_insert; DELETE FROM mcp_tool_listings;
      INSERT INTO mcp_servers (id, name, origin, created_at) VALUES ('moved', 'moved', 'owner', 1)`);
    const version = db.prepare(`INSERT INTO mcp_server_versions (server_id, version, transport, settings_json, timeout_ms, target,
      declared_tools_json, author, created_at) VALUES ('moved', ?, 'http', '{}', 1000, ?, '[]', 'owner', 1)`);
    version.run(1, 'https://old.example');
    version.run(2, 'https://new.example');
    const listing = db.prepare(`INSERT INTO mcp_tool_listings (id, server_id, listed_version, target, source, tools_json, listed_at, accepted_at)
      VALUES (?, 'moved', ?, ?, ?, '[]', 1, ?)`);
    for (const [id, source, listed, accepted] of listings) {
      listing.run(id, listed, listed === 1 ? 'https://old.example' : 'https://new.example', source, accepted || null);
    }
    db.exec(`CREATE TRIGGER mcp_tool_listings_current_insert BEFORE INSERT ON mcp_tool_listings
      WHEN NEW.source <> 'listed' BEGIN SELECT RAISE(ABORT, 'historical tool listings are read-only'); END`);
    migrate(db);
    expect(db.prepare('SELECT id FROM mcp_tool_listings ORDER BY seq').pluck().all()).toEqual(kept);
  });

  it('moves a long history of listings in one pass', () => {
    const db = openV56TestDb();
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
      INSERT INTO mcp_tool_listings (id, server_id, listed_version, target, source, tools_json, listed_at)
      SELECT 'long-' || i, server_id, listed_version, target, 'listed', '[]', 1 FROM n, (SELECT * FROM mcp_tool_listings WHERE id = 'listing-c')`);
    const started = performance.now();
    migrate(db);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(db.prepare('SELECT count(*) FROM mcp_tool_listings').pluck().get()).toBe(20_002);
  });

  it('stops at a value of the wrong type and names only the table', () => {
    const db = openV56TestDb();
    db.exec("INSERT INTO management_audit (actor, action, occurred_at) VALUES ('a', 'b', 'private text')");
    const before = db.serialize();
    const error = captured(() => migrate(db));
    expect(error).toBeInstanceOf(UpgradeBlockedError);
    expect(error).toMatchObject({ version: 57, table: 'management_audit' });
    expect(String(error)).not.toContain('private text');
    expect(db.serialize().equals(before)).toBe(true);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('shows current connections without the retired and the ones being removed', () => {
    const db = openV56TestDb();
    migrate(db);
    expect(db.prepare('SELECT id FROM current_connections').pluck().all()).toEqual(['connection-1']);
  });
});

describe('v58', () => {
  it('gives no run a new snapshot version', () => {
    const db = openV56TestDb();
    const versions = db.prepare('SELECT id, snapshot_version, synced_snapshot_version FROM runs ORDER BY id');
    const before = versions.all();
    migrate(db);
    expect(versions.all()).toEqual(before);
  });

  it('reads the version of plans and verdicts', () => {
    const db = openV56TestDb();
    migrate(db);
    const plan = db.prepare('SELECT schema_version FROM run_plan_revisions').pluck();
    expect(plan.get()).toBe(2);
    db.exec("UPDATE run_plan_revisions SET plan_json = json_remove(plan_json, '$.schemaVersion')");
    expect(plan.get()).toBeNull();
    const verdict = db.prepare('SELECT schema_version, has_criteria_checks FROM run_review_rounds').raw();
    expect(verdict.get()).toEqual([2, 1]);
    db.exec("UPDATE run_review_rounds SET verdict_json = json_remove(verdict_json, '$.criteriaChecks')");
    expect(verdict.get()).toEqual([2, 0]);
    db.exec('UPDATE run_review_rounds SET verdict_json = NULL');
    expect(verdict.get()).toEqual([null, 0]);
  });

  it('moves every list to its table, in order', () => {
    const db = openV56TestDb();
    migrate(db);
    const all = (sql: string) => db.prepare(sql).raw().all();
    expect(all('SELECT piece_id, ordinal, text FROM run_piece_checks ORDER BY piece_id DESC, ordinal')).toEqual([
      ['stream-rows', 1, 'Memory stays flat'], ['stream-rows', 2, 'Empty files work'], ['page-results', 1, 'A page has at most 100 rows'],
    ]);
    expect(all('SELECT * FROM run_piece_dependencies')).toEqual([['run-1', 'page-results', 1, 'stream-rows']]);
    expect(all('SELECT * FROM run_piece_closed_pulls')).toEqual([['run-1', 'stream-rows', 1, 5, 'https://github.com/example/widgets/pull/5']]);
    expect(all('SELECT * FROM run_local_turn_statuses ORDER BY ordinal')).toEqual([
      ['session-c', 1, 'queued', 1790000000000, null], ['session-c', 2, 'completed', 1790000000000, 'Plan written.'],
    ]);
    expect(all('SELECT * FROM run_local_turn_assets ORDER BY kind DESC')).toEqual([
      ['session-c', 'skill', 1, 'factory-planner'], ['session-c', 'script', 1, 'validate-plan.mjs'],
    ]);
  });

  it.each([
    ['run_piece_checks', 'run_pieces', 'acceptance_checks', '[5]'],
    ['run_piece_checks', 'run_pieces', 'acceptance_checks', '"text"'],
    ['run_piece_checks', 'run_pieces', 'acceptance_checks', '{}'],
    ['run_piece_dependencies', 'run_pieces', 'depends_on', '[null]'],
    ['run_piece_closed_pulls', 'run_pieces', 'closed_prs', '[{"number":"5","url":"u"}]'],
    ['run_piece_closed_pulls', 'run_pieces', 'closed_prs', '[7]'],
    ['run_local_turn_statuses', 'run_local_turns', 'status_history_json', '[{"status":"queued"}]'],
    ['run_local_turn_statuses', 'run_local_turns', 'status_history_json', '[{"status":"queued","at":1,"note":5}]'],
    ['run_local_turn_assets', 'run_local_turns', 'agent_skills_json', '[["a"]]'],
    ['run_local_turn_assets', 'run_local_turns', 'agent_scripts_json', '{}'],
  ])('stops at a list of the wrong shape and names %s (%s.%s = %s)', (table, source, column, value) => {
    const db = openV56TestDb();
    db.prepare(`UPDATE ${source} SET ${column} = ?`).run(value);
    const before = db.serialize();
    expect(captured(() => migrate(db))).toMatchObject({ constructor: UpgradeBlockedError, version: 58, table });
    expect(db.serialize().equals(before)).toBe(true);
  });
});

it('names no table when a constraint of an unknown table fails', () => {
  const db = openV56TestDb();
  const error = captured(() => migrate(db, [{ version: 57, sql: 'CREATE TABLE t (a INTEGER CHECK (a > 0)); INSERT INTO t VALUES (0)' }]));
  expect(error).toBeInstanceOf(UpgradeBlockedError);
  expect(error).toMatchObject({ version: 57, table: null });
});

it('creates the same objects through createSchema and migrate', () => {
  const db = new SQLiteDatabase(':memory:');
  createSchema(db);
  expect(describeSchema(db)).toEqual(expectedSchema());
  expect(versionOf(db)).toBe(0);
});
