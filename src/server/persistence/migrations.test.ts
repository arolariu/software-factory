import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { hasCurrentSchema, migrate } from './migrations.js';
import { openDatabase } from './open.js';

function migrated() {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

it('rejects migration gaps and downgrades without overwriting the existing version', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-migration-'));
  const db = openDatabase(join(directory, 'data.sqlite'));
  try {
    expect(() => migrate(db, [{ version: 2, sql: 'SELECT 1' }])).toThrow('contiguous');
    db.pragma('user_version = 999');
    expect(() => migrate(db)).toThrow('newer image');
    expect(db.pragma('user_version', { simple: true })).toBe(999);
  } finally {
    db.close();
    expect(hasCurrentSchema(db)).toBe(false);
    rmSync(directory, { recursive: true });
  }
});

it('upgrades a foundation database without losing existing connection IDs or rows', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-upgrade-'));
  const db = openDatabase(join(directory, 'data.sqlite'));
  try {
    migrate(db, [{ version: 1, sql: readFileSync(new URL('./001-foundation.sql', import.meta.url), 'utf8') }]);
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    `);
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare('SELECT id, generation FROM repo_connections').all()).toEqual([{ id: 'c1', generation: 1 }]);
    expect(db.prepare('SELECT * FROM connection_access').all()).toEqual([]);
  } finally {
    db.close();
    rmSync(directory, { recursive: true });
  }
});

it('upgrades the prior hosted schema without changing the owner or shared-app registration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-hosted-upgrade-'));
  const db = openDatabase(join(directory, 'data.sqlite'));
  try {
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readFileSync(new URL(`./${name}.sql`, import.meta.url), 'utf8') })));
    db.exec(`INSERT INTO management_owner VALUES (1,'github','github.com','42','previous-shared-app');
      INSERT INTO management_settings VALUES (1,9,0)`);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare('SELECT subject,registration_id FROM management_owner').get()).toEqual({
      subject: '42', registration_id: 'previous-shared-app',
    });
    expect(db.prepare('SELECT version,repository_enabled FROM management_settings').get()).toEqual({ version: 9, repository_enabled: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM task_starts').get()).toEqual({ n: 0 });
  } finally { db.close(); rmSync(directory, { recursive: true }); }
});

it('creates the capability store tables and keeps versions immutable', () => {
  const db = migrated();
  try {
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(11);
    expect(hasCurrentSchema(db)).toBe(true);
    db.exec("INSERT INTO skills VALUES ('s','alpha','owner',NULL,1)");
    db.exec(`INSERT INTO skill_versions VALUES ('s',1,'${'a'.repeat(64)}','d',0,'owner',NULL,NULL,1)`);
    expect(() => db.exec("UPDATE skill_versions SET description='x'")).toThrow('skill versions are immutable');
    expect(() => db.exec("INSERT INTO skills VALUES ('t','ALPHA','owner',NULL,1)")).toThrow(/UNIQUE/);
    db.exec("INSERT INTO skill_files VALUES ('s',1,'SKILL.md','text','body')");
    expect(() => db.exec("UPDATE skill_files SET content='x'")).toThrow('skill files are immutable');
    db.exec("INSERT INTO mcp_servers VALUES ('m','docs','owner',NULL,1)");
    db.exec("INSERT INTO mcp_server_versions VALUES ('m',1,'http','{}',30000,'https://mcp.example','[]','owner',NULL,NULL,1)");
    expect(() => db.exec('UPDATE mcp_server_versions SET timeout_ms=2000')).toThrow('server versions are immutable');
    expect(() => db.exec("INSERT INTO mcp_servers VALUES ('n','DOCS','owner',NULL,1)")).toThrow(/UNIQUE/);
  } finally {
    db.close();
  }
});

it('indexes tool listings by version, and default loadouts by the skill or server they reference', () => {
  const db = migrated();
  try {
    const indexes = db.prepare<[], { name: string; tbl_name: string }>(`SELECT name, tbl_name FROM sqlite_schema WHERE type = 'index'
      AND sql IS NOT NULL AND tbl_name IN ('mcp_tool_listings', 'default_loadout_skills', 'default_loadout_tools') ORDER BY name`).all();
    const columns = (index: string) =>
      db.prepare<[string], { name: string }>('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index).map(({ name }) => name);
    expect(indexes.map(({ name, tbl_name }) => [name, tbl_name, columns(name)])).toEqual([
      ['default_loadout_skills_by_skill', 'default_loadout_skills', ['skill_id']],
      ['default_loadout_tools_by_server', 'default_loadout_tools', ['server_id']],
      ['mcp_tool_listings_by_version', 'mcp_tool_listings', ['server_id', 'listed_version']],
    ]);
  } finally {
    db.close();
  }
});

it('refuses to delete a skill a default loadout still references', () => {
  const db = migrated();
  try {
    db.exec(`INSERT INTO users VALUES ('owner');
      INSERT INTO skills VALUES ('s','alpha','owner',NULL,1);
      INSERT INTO default_loadout_settings VALUES ('owner',1);
      INSERT INTO default_loadout_skills VALUES ('owner','planner','s')`);
    expect(() => db.exec("DELETE FROM skills WHERE id='s'")).toThrow(/FOREIGN KEY/);
  } finally {
    db.close();
  }
});
