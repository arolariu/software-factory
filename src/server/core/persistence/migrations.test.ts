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
  it('preserves published v62 information heads without inventing local consent', () => {
    const db = openV56TestDb();
    migrate(db, migrations.filter(step => step.version <= 62));
    db.exec(`INSERT INTO repository_information_operations
      (connection_id,generation,request_id,fingerprint,repository_key,source_commit,digest,marker,author_hash,state,head,adopted)
      SELECT id,generation,'first','fingerprint','key','source','digest','marker','author','confirmed','verified',0
      FROM current_connections LIMIT 1`);
    migrate(db);
    expect(db.prepare('SELECT * FROM repository_information_operations').get())
      .toMatchObject({ state: 'confirmed', head: 'verified', scope_digest: null });
    expect(db.prepare('SELECT group_digest FROM repository_information_scope').all()).toEqual([]);
    expect(describeSchema(db)).toEqual(expectedSchema());
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('retires unclassified approvals only for bindings with v64 processing changes', () => {
    const db = openV56TestDb();
    migrate(db, migrations.filter(step => step.version <= 63));
    const key = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    const approve = db.prepare(`INSERT INTO repository_information_scope
      (connection_id,generation,repository_key,source_ref,policy,group_digest,revision)
      VALUES (?,?,?,?,1,lower(hex(zeroblob(32))),'approved')`);
    approve.run('connection-old', 2, key, 'legacy');
    migrate(db, migrations.filter(step => step.version <= 64));
    approve.run('connection-1', 2, key, 'main');
    approve.run('connection-1', 2, key, 'release');
    approve.run('connection-1', 1, key, 'other-generation');
    approve.run('connection-1', 2, other, 'other-repository');
    approve.run('connection-2', 1, other, 'query-only');
    db.prepare(`INSERT INTO repository_information_configuration
      (connection_id,generation,repository_key,revision,override_json,processing_revision,query_revision)
      VALUES ('connection-1',2,?,1,'{"formats":["markdown"]}','narrowed',NULL),
             ('connection-2',1,?,1,'{"ranking":{"limit":1}}',NULL,'query')`).run(key, other);

    migrate(db);
    expect(db.prepare('SELECT source_ref FROM repository_information_scope ORDER BY source_ref').pluck().all())
      .toEqual(['legacy', 'other-generation', 'other-repository', 'query-only']);
    db.close();
  });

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

/** How columns differ after all steps. The tests of each step check the values that moved elsewhere. */
interface ColumnChanges {
  readonly moved?: readonly string[];
  readonly added?: readonly string[];
  readonly renamed?: Readonly<Record<string, string>>;
  /** ISO text that became milliseconds. */
  readonly times?: readonly string[];
}
const columnChanges: Readonly<Record<string, ColumnChanges>> = {
  repository_issue_updates: { added: ['dispatched'] },
  agent_versions: { moved: ['skills_json', 'tools_json'] },
  issue_brainstorm_publications: { renamed: { result: 'result_json' } },
  issue_brainstorm_versions: { renamed: { candidate: 'candidate_json' } },
  issue_brainstorms: { moved: ['seed', 'roster'], added: ['seed_json'] },
  job_records: {
    moved: ['skills_json', 'mcp_servers_json'], times: ['created_at', 'updated_at', 'deleted_at', 'last_schedule_error_at'],
  },
  job_runs: {
    moved: ['external_ref_json', 'input_snapshot_json', 'output_json', 'drafts_json'],
    added: ['ref_issue_number', 'ref_issue_url', 'ref_task_id', 'ref_task_url', 'ref_pull_number', 'ref_pull_url', 'input_target_branch',
      'input_instructions_digest', 'input_context_summary', 'input_context_digest', 'report_markdown', 'report_truncated'],
    times: ['scheduled_slot', 'lease_expires_at', 'started_at', 'finished_at'],
  },
  job_versions: {
    moved: ['contract_json'], times: ['saved_at'],
    added: ['cron', 'timezone', 'target_branch', 'model', 'reasoning_effort', 'runtime', 'output_policy'],
  },
  local_git_operations: { renamed: { result: 'result_json' } },
  management_flows: { moved: ['context'], added: ['host', 'binding', 'purpose', 'requester_id', 'intent_json'] },
  plugin_versions: {
    moved: ['parts_json'], added: ['agent_count', 'skill_count', 'mcp_server_count', 'doc_count', 'script_count', 'unsupported_count'],
  },
  repository_rows: { renamed: { payload: 'payload_json' } },
  repository_sync: { moved: ['sources'] },
  run_local_turns: { moved: ['status_history_json', 'agent_skills_json', 'agent_scripts_json'] },
  run_pieces: { moved: ['acceptance_checks', 'depends_on', 'closed_prs'] },
  work_item_metadata: {
    moved: ['draft_meta_json', 'attachments_json'], added: ['draft_enhanced_with_copilot', 'draft_visual_evidence_included'],
  },
};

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
    for (const [table, { moved = [], renamed = {}, times = [] }] of Object.entries(columnChanges)) {
      for (const row of before.get(table)!) {
        for (const column of moved) delete row[column];
        for (const column of times) if (row[column] !== null) row[column] = Date.parse(row[column] as string);
        for (const [from, to] of Object.entries(renamed)) {
          row[to] = row[from];
          delete row[from];
        }
      }
    }
    migrate(db);
    for (const table of tables) {
      const kept = before.get(table)!.filter((row) => row['source'] !== 'runner').map(({ source, ...row }) =>
        table === 'mcp_tool_listings' ? row : { ...row, ...(source !== undefined && { source }) });
      const after = rowsOf(db, table).map(({ seq, ...row }) => table === 'run_activity_events' ? { seq, ...row } : row);
      for (const row of after) for (const column of columnChanges[table]?.added ?? []) delete row[column];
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

describe('v59', () => {
  const upgraded = () => {
    const db = openV56TestDb();
    migrate(db);
    return { db, all: (sql: string) => db.prepare(sql).raw().all() };
  };

  const draftWith = (changes: object) => JSON.stringify([{
    id: 'd', kind: 'issue', title: 't', summary: '', body: 'b', labels: [], status: 'pending', publishedAt: null, publishedUrl: null,
    publishedNumber: null, ...changes,
  }]);

  it('moves job times, contracts, references and drafts', () => {
    const { all } = upgraded();
    expect(all('SELECT created_at, updated_at, deleted_at FROM job_records')).toEqual([
      [Date.parse('2026-12-20T06:00:00.000Z'), Date.parse('2026-12-20T06:00:00.123Z'), null],
    ]);
    expect(all('SELECT cron, timezone, target_branch, model, reasoning_effort, runtime, output_policy FROM job_versions')).toEqual([
      ['0 6 * * *', 'UTC', 'main', 'model-a', 'medium', 'factory_managed', 'draft_issues'],
    ]);
    expect(all('SELECT ref_issue_number, ref_issue_url, ref_task_id, ref_task_url, ref_pull_number, ref_pull_url FROM job_runs ORDER BY run_number')).toEqual([
      [null, null, null, null, null, null], [10, 'https://github.com/example/widgets/issues/10', null, null, null, null],
    ]);
    expect(all(`SELECT input_target_branch, input_instructions_digest, input_context_summary, input_context_digest, report_markdown, report_truncated
      FROM job_runs ORDER BY run_number`)).toEqual([
      ['main', '0a1b2c3d', 'Two new issues.', '0a1b2c3e', '# Report', 0], [null, null, null, null, null, null],
    ]);
    expect(all('SELECT * FROM job_run_drafts')).toEqual([
      ['connection-1', 'daily-triage', 's-20261220T060000Z', 1, 'draft-1', 'issue', 'Label imports', 'Add a label.', 'Please label it.', 'pending',
        null, null, null, null, null],
    ]);
    expect(all('SELECT * FROM job_run_draft_labels')).toEqual([
      ['connection-1', 'daily-triage', 's-20261220T060000Z', 1, 1, 'performance'],
      ['connection-1', 'daily-triage', 's-20261220T060000Z', 1, 2, 'imports'],
    ]);
  });

  it.each(['2026-12-20T06:00:00Z', '2026-12-20T06:00:00.5Z', '2026-12-20T06:00:00.1239Z', '2026-12-20T06:00:00.99999999Z'])('reads %s as the program does', (text) => {
    const db = openV56TestDb();
    const time = Date.parse(text);
    db.prepare('UPDATE job_records SET updated_at = ?').run(text);
    db.prepare('UPDATE job_versions SET saved_at = ?').run(text);
    db.prepare('UPDATE job_runs SET finished_at = ?, drafts_json = ?').run(text, draftWith({ publishedAt: text, publishClaimExpiresAt: text }));
    migrate(db);
    const times = (sql: string) => new Set(db.prepare(sql).raw().all().flat());
    expect(times('SELECT updated_at FROM job_records')).toEqual(new Set([time]));
    expect(times('SELECT saved_at FROM job_versions')).toEqual(new Set([time]));
    expect(times('SELECT finished_at FROM job_runs')).toEqual(new Set([time]));
    expect(times('SELECT published_at, claim_expires_at FROM job_run_drafts')).toEqual(new Set([time]));
  });

  it('moves a published draft and one that is being published', () => {
    const db = openV56TestDb();
    const draft = { id: 'd', kind: 'pr', title: 't', summary: '', body: 'b', labels: [] };
    db.prepare("UPDATE job_runs SET drafts_json = ? WHERE run_key = 'm-1'").run(JSON.stringify([
      { ...draft, status: 'published', publishedAt: '2026-12-20T07:00:00.5Z', publishedUrl: 'https://github.com/a/b/issues/1', publishedNumber: 1 },
      { ...draft, status: 'publishing', publishedAt: null, publishedUrl: null, publishedNumber: null,
        publishClaimedBy: 'inst-0a1b2c3d', publishClaimExpiresAt: '2026-12-20T07:00:01Z' },
    ]));
    migrate(db);
    expect(db.prepare(`SELECT status, published_at, published_url, published_number, claimed_by, claim_expires_at FROM job_run_drafts
      WHERE run_key = 'm-1' ORDER BY ordinal`).raw().all()).toEqual([
      ['published', Date.parse('2026-12-20T07:00:00.500Z'), 'https://github.com/a/b/issues/1', 1, null, null],
      ['publishing', null, null, null, 'inst-0a1b2c3d', Date.parse('2026-12-20T07:00:01Z')],
    ]);
  });

  it.each([
    ['job_records', 'job_records', 'updated_at', '2026-12-31T23:59:60Z'],
    ['job_records', 'job_records', 'last_schedule_error_at', 'nonsense nonsense nonsense', "last_schedule_error_code = 'X'"],
    ['job_records', 'job_records', 'created_at', '00000001797746400000'],
    ['job_versions', 'job_versions', 'saved_at', '2026-12-31T23:59:60Z'],
    ['job_versions', 'job_versions', 'contract_json', '{"timezone":"UTC"}'],
    ['job_versions', 'job_versions', 'contract_json', '{"cron":"* * * * *","timezone":"UTC","targetBranch":5,"model":"","reasoningEffort":"low","runtime":"factory_managed","outputPolicy":"draft_pr"}'],
    ['job_runs', 'job_runs', 'finished_at', 'nonsense nonsense nonsense'],
    ['job_runs', 'job_runs', 'external_ref_json', '{"issueNumber":"10"}'],
    ['job_runs', 'job_runs', 'external_ref_json', '{"taskId":10}'],
    ['job_runs', 'job_runs', 'external_ref_json', '[]'],
    ['job_runs', 'job_runs', 'input_snapshot_json', '{"targetBranch":"main","instructionsDigest":"0a","contextSummary":"s"}'],
    ['job_runs', 'job_runs', 'input_snapshot_json', '{}'],
    ['job_runs', 'job_runs', 'output_json', '{"reportMarkdown":"r"}'],
    ['job_runs', 'job_runs', 'output_json', '{"reportMarkdown":"r","truncated":0}'],
    ['job_run_drafts', 'job_runs', 'drafts_json', '[{}]'],
    ['job_run_drafts', 'job_runs', 'drafts_json', '{}'],
    ['job_run_drafts', 'job_runs', 'drafts_json', draftWith({ title: 5 })],
    ['job_run_drafts', 'job_runs', 'drafts_json', draftWith({ publishedAt: 'nonsense' })],
    ['job_run_drafts', 'job_runs', 'drafts_json', draftWith({ publishedAt: 1 })],
    ['job_run_drafts', 'job_runs', 'drafts_json', draftWith({ publishedAt: 'now' })],
    ['job_run_drafts', 'job_runs', 'drafts_json', draftWith({ publishClaimExpiresAt: '12345678' })],
    ['job_run_drafts', 'job_runs', 'drafts_json', draftWith({ publishedNumber: '1' })],
    ['job_run_draft_labels', 'job_runs', 'drafts_json', draftWith({ labels: [5] })],
    ['job_run_draft_labels', 'job_runs', 'drafts_json', draftWith({ labels: 'text' })],
    ['job_run_draft_labels', 'job_runs', 'drafts_json', draftWith({ labels: undefined })],
    ['job_versions', 'job_versions', 'contract_json', '{'],
    ['job_runs', 'job_runs', 'external_ref_json', '{'],
    ['job_runs', 'job_runs', 'input_snapshot_json', '{'],
    ['job_runs', 'job_runs', 'output_json', '{'],
    ['job_run_drafts', 'job_runs', 'drafts_json', '{'],
    ['job_pending_completions', 'job_pending_completions', 'run_doc_json', '{'],
  ])('stops at a job value it can\'t read and names %s (%s.%s = %s)', (table, source, column, value, also = `${column} = ${column}`) => {
    const db = openV56TestDb();
    db.prepare(`UPDATE ${source} SET ${also}, ${column} = ?`).run(value);
    const before = db.serialize();
    expect(captured(() => migrate(db))).toMatchObject({ constructor: UpgradeBlockedError, version: 59, table });
    expect(db.serialize().equals(before)).toBe(true);
  });
});

describe('v59 agents and plugins', () => {
  it('moves the skills and tools of an agent, and the counts of a plugin', () => {
    const db = openV56TestDb();
    migrate(db);
    const all = (sql: string) => db.prepare(sql).raw().all();
    expect(all('SELECT * FROM agent_version_skills')).toEqual([['agent-1', 1, 1, 'repo-conventions']]);
    expect(all('SELECT * FROM agent_version_tools')).toEqual([['agent-1', 1, 1, 'view'], ['agent-1', 1, 2, 'grep']]);
    expect(all('SELECT agent_count, skill_count, mcp_server_count, doc_count, script_count, unsupported_count FROM plugin_versions'))
      .toEqual([[0, 1, 1, 2, 0, 0]]);
  });

  it.each([
    ['agent_version_skills', 'agent_versions', 'skills_json', '[5]'],
    ['agent_version_skills', 'agent_versions', 'skills_json', '"a"'],
    ['agent_version_tools', 'agent_versions', 'tools_json', '{}'],
    ['plugin_versions', 'plugin_versions', 'parts_json', '{"agents":0,"skills":1,"mcpServers":1,"scripts":0,"unsupported":0}'],
    ['plugin_versions', 'plugin_versions', 'parts_json', '{"agents":"0","skills":1,"mcpServers":1,"docs":0,"scripts":0,"unsupported":0}'],
  ])('stops at a list or count of the wrong type and names %s (%s.%s = %s)', (table, source, column, value) => {
    const db = openV56TestDb();
    const trigger = expectedSchema().get(`trigger ${source}_immutable`)!;
    db.exec(`DROP TRIGGER ${source}_immutable`);
    db.prepare(`UPDATE ${source} SET ${column} = ?`).run(value);
    db.exec(trigger);
    const before = db.serialize();
    expect(captured(() => migrate(db))).toMatchObject({ constructor: UpgradeBlockedError, version: 59, table });
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('refuses to edit the skills and tools of a version, and removes them with it', () => {
    const db = openV56TestDb();
    migrate(db);
    for (const table of ['agent_version_skills', 'agent_version_tools']) {
      expect(() => db.exec(`UPDATE ${table} SET name = 'x'`)).toThrow('agent versions are immutable');
    }
    expect(() => db.exec("UPDATE plugin_versions SET note = 'x'")).toThrow('plugin versions are immutable');
    db.exec("DELETE FROM agents WHERE id = 'agent-1'");
    expect(db.prepare('SELECT (SELECT count(*) FROM agent_version_skills) + (SELECT count(*) FROM agent_version_tools)').pluck().get()).toBe(0);
  });
});

describe('v59 brainstorms and issue edits', () => {
  it('moves peers and missing context out of a discussion', () => {
    const db = openV56TestDb();
    migrate(db);
    const all = (sql: string) => db.prepare(sql).raw().all();
    expect(all('SELECT * FROM issue_brainstorm_peers')).toEqual([
      ['board-1', 1, 'model-a', 'high', 1.5, 0], ['board-1', 2, 'model-b', null, null, 1],
    ]);
    expect(all('SELECT * FROM issue_brainstorm_missing_context')).toEqual([['board-1', 1, 'recent_issues']]);
    expect(all('SELECT seed_json FROM issue_brainstorms')).toEqual([
      ['{"title":"Faster imports","body":"Large files time out.","labels":["performance"]}'],
    ]);
  });

  it('keeps an erased discussion and one without missing context as they are', () => {
    const db = openV56TestDb();
    const seed = '{ "prompt": "Spaces stay" }';
    db.prepare(`INSERT INTO issue_brainstorms SELECT 'board-2', owner_id, connection_id, generation, provider, repository_id, account_id,
      title, ?, roster, state, sequence, guidance_sequence, round, remaining, version, problem, updated_at, display_name FROM issue_brainstorms`).run(seed);
    db.exec("UPDATE issue_brainstorms SET seed = NULL WHERE id = 'board-1'");
    migrate(db);
    expect(db.prepare('SELECT id, seed_json FROM issue_brainstorms ORDER BY id').raw().all()).toEqual([['board-1', null], ['board-2', seed]]);
    expect(db.prepare('SELECT count(*) FROM issue_brainstorm_missing_context').pluck().get()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM issue_brainstorm_peers').pluck().get()).toBe(4);
  });

  const peer = { model: 'm', reasoningEffort: null, credits: null };
  const member = (changes: object) => JSON.stringify([{ peer: 1, ...peer, ...changes }, { peer: 2, ...peer }]);
  it.each([
    ['issue_brainstorm_peers', 'issue_brainstorms', 'roster', member({ model: undefined })],
    ['issue_brainstorm_peers', 'issue_brainstorms', 'roster', member({ peer: '1' })],
    ['issue_brainstorm_peers', 'issue_brainstorms', 'roster', member({ reasoningEffort: 5 })],
    ['issue_brainstorm_peers', 'issue_brainstorms', 'roster', member({ credits: '1' })],
    ['issue_brainstorm_peers', 'issue_brainstorms', 'roster', member({ usageIncomplete: 1 })],
    ['issue_brainstorm_peers', 'issue_brainstorms', 'roster', '[1,2]'],
    ['issue_brainstorm_missing_context', 'issue_brainstorms', 'seed', '{"missingContext":[5]}'],
    ['issue_brainstorm_missing_context', 'issue_brainstorms', 'seed', '{"missingContext":"labels"}'],
    ['repository_issue_updates', 'repository_issue_updates', 'result_json', '{'],
  ])('stops at a discussion or issue edit it can\'t read and names %s (%s.%s = %s)', (table, source, column, value) => {
    const db = openV56TestDb();
    db.prepare(`UPDATE ${source} SET ${column} = ?`).run(value);
    const before = db.serialize();
    expect(captured(() => migrate(db))).toMatchObject({ constructor: UpgradeBlockedError, version: 59, table });
    expect(db.serialize().equals(before)).toBe(true);
  });
});

describe('v59 Sync, work items and sign-ins', () => {
  it('moves Sync results, work item details and sign-ins', () => {
    const db = openV56TestDb();
    migrate(db);
    const all = (sql: string) => db.prepare(sql).raw().all();
    expect(all('SELECT * FROM repository_sync_sources')).toEqual([
      ['sync-1', 1, 'work_items', 'updated'], ['sync-1', 2, 'pull_requests', 'unchanged'],
    ]);
    expect(all('SELECT draft_enhanced_with_copilot, draft_visual_evidence_included FROM work_item_metadata ORDER BY work_item_key'))
      .toEqual([[1, 0], [null, null]]);
    expect(all('SELECT * FROM work_item_attachments')).toEqual([
      ['connection-1', '7', 1, 'attachments/shot.png', '4444444444444444444444444444444444444444', 'image/png', 'shot.png'],
    ]);
    expect(all('SELECT host, binding, purpose, requester_id, intent_json FROM management_flows')).toEqual([
      ['github.com', 'binding', 'repository', 'owner', '{"intent":"connect","target":null,"connection":null}'],
    ]);
  });

  const flow = (changes: object) => JSON.stringify({ host: 'h', binding: 'b', intent: {}, purpose: 'portal', requesterId: null, ...changes });
  const attachment = (changes: object) => JSON.stringify([{ repositoryPath: 'p', commitSha: 's', mimeType: 'm', displayName: 'd', ...changes }]);
  it.each([
    ['repository_sync_sources', 'repository_sync', 'sources', '[{"name":5,"state":"updated"}]'],
    ['repository_sync_sources', 'repository_sync', 'sources', '[{"name":"sessions"}]'],
    ['repository_sync_sources', 'repository_sync', 'sources', '["sessions"]'],
    ['repository_sync_sources', 'repository_sync', 'sources', '{}'],
    ['work_item_metadata', 'work_item_metadata', 'draft_meta_json', '{"enhancedWithCopilot":true}'],
    ['work_item_metadata', 'work_item_metadata', 'draft_meta_json', '{"enhancedWithCopilot":1,"visualEvidenceIncluded":false}'],
    ['work_item_attachments', 'work_item_metadata', 'attachments_json', attachment({ commitSha: undefined })],
    ['work_item_attachments', 'work_item_metadata', 'attachments_json', attachment({ displayName: 5 })],
    ['work_item_attachments', 'work_item_metadata', 'attachments_json', '"text"'],
    ['management_flows', 'management_flows', 'context', flow({ binding: undefined })],
    ['management_flows', 'management_flows', 'context', flow({ host: 5 })],
    ['management_flows', 'management_flows', 'context', flow({ requesterId: 5 })],
    ['management_flows', 'management_flows', 'context', flow({ intent: 'connect' })],
  ])('stops at a Sync, work item or sign-in it can\'t read and names %s (%s.%s = %s)', (table, source, column, value) => {
    const db = openV56TestDb();
    db.prepare(`UPDATE ${source} SET ${column} = ?`).run(value);
    const before = db.serialize();
    expect(captured(() => migrate(db))).toMatchObject({ constructor: UpgradeBlockedError, version: 59, table });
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
