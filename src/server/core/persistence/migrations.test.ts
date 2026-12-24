import { mkdtempDisposableSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { lifecycleActivitySourceVersion } from '../security/activity-redact.js';
import { hasCurrentSchema, isBlockedUpgrade, migrate, migrations, SCHEMA_VERSION } from './migrations.js';
import { openDatabase } from './open.js';

const SQL_RUN_STATES = [
  'planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
  'resolving_conflicts', 'ready_for_review', 'completed', 'needs_attention',
  'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped', 'failed',
] as const;
const SQL_TERMINAL_RUN_STATES = ['completed', 'rejected', 'stopped', 'failed'] as const;

function migrated(version = SCHEMA_VERSION) {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, migrations.slice(0, version));
  return db;
}

function previousInstallation() {
  const db = migrated(53);
  db.exec(`
    INSERT INTO users VALUES ('u');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i','u','github','github.com','42');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('r','github','github.com','1','2','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c','r','u','i',1);
    INSERT INTO byoc_settings (singleton,gateway_key_ref,updated_at) VALUES (1,'gateway-ref',1);
    INSERT INTO runners (id,user_id,public_key,name,platform,arch,version,protocol_version,state,created_at,updated_at)
      VALUES ('machine','u','key','box','linux','x64','1',1,'paired',1,1);
    INSERT INTO run_defaults VALUES ('u','byoc','planner','implementer','reviewer',11,'merger');
    INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
      repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
      parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
      state,next_poll_at,created_at,updated_at,activity_finalized_at)
      VALUES ('run','u','c','r','i',1,'account','org','repo','2','main','owner','42','7',7,'Existing',
        'https://github.com/org/repo/issues/7','factory_managed','model','auto','auto',0,'completed',1,1,500,500);
    INSERT INTO run_sessions (id,run_id,role,work_mode,model,active,created_at,updated_at)
      VALUES ('session','run','planner','factory_managed','model',0,1,1);
    INSERT INTO run_activity_events (run_id,runtime_source,event_id,sdk_type,category,level,status,title,payload_json,occurred_at)
      VALUES ('run','engine','old','engine.started','lifecycle',1,'info','Started','{}',1),
             ('run','factory_managed','pruned','other','other',4,'info','Pruned','{}',2);
    DELETE FROM run_activity_events WHERE event_id='pruned';
    INSERT INTO job_records VALUES ('c','u','daily','${'a'.repeat(40)}','Daily','','active',1,'0 7 * * *','UTC',
      'main','model','medium','factory_managed','[]','[]','report_only','2026-12-10T07:00:00Z','2026-12-10T07:00:00Z',NULL,NULL,NULL);
    INSERT INTO job_versions VALUES ('c','daily',1,'${'a'.repeat(40)}','2026-12-10T07:00:00Z','',
      '{"runtime":"factory_managed","skills":[],"mcpServers":[]}', 'Report');
    INSERT INTO job_runs VALUES ('c','daily','manual','${'a'.repeat(40)}',1,'manual',NULL,1,'instance',
      '2026-12-10T07:45:00Z','2026-12-10T07:00:00Z',NULL,0,'factory_managed','model','medium',
      'report_only',NULL,'running','',NULL,NULL,NULL,NULL,'[]');
    INSERT INTO job_pending_completions VALUES ('c','u','daily','manual','{"runtime":"factory_managed"}',1,1,1);
    INSERT INTO artifact_effects (id,user_id,connection_id,scope_id,namespace,operation,request_id,branch_name,
      repository_path,display_name,mime_type,size_bytes,content_digest,host,state,reserved_at,updated_at)
      VALUES ('effect','u','c','scope','workers','put_artifact','req','software-factory-artifacts-owner',
        'workers/device.json','device.json','application/json',10,'${'a'.repeat(64)}','github.com','failed',1,1);
  `);
  return db;
}

it('creates only the current two-mode schema on fresh installs', () => {
  const db = migrated();
  try {
    expect(db.prepare("SELECT name FROM pragma_table_info('runs') WHERE name='runner_id'").get()).toBeUndefined();
    expect(db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND (name GLOB 'byoc_*' OR name GLOB 'runner*' OR name LIKE '%loadout%')`).all()).toEqual([]);
    expect(db.pragma('user_version', { simple: true })).toBe(56);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.exec('DROP TABLE identity_retired_credentials');
    expect(hasCurrentSchema(db)).toBe(false);
  } finally { db.close(); }
});

it('upgrades v53 without rerouting work, reusing activity cursors or dropping owner definitions', () => {
  const db = previousInstallation();
  try {
    db.exec(`
      INSERT INTO runner_copilot_grants VALUES ('g','machine','u','i','github.com','binding','grant-ref','active',1,1,NULL);
      INSERT INTO runner_copilot_flows VALUES ('f','machine','u','session','pending','flow-ref',10,2,3);
      INSERT INTO mcp_servers VALUES ('seed','software-factory','builtin',NULL,1,NULL);
      INSERT INTO mcp_server_versions VALUES ('seed',1,'builtin','{}',60000,'builtin:software-factory','[]','release','1',NULL,1);
      INSERT INTO default_loadout_settings VALUES ('u',1);
      INSERT INTO default_loadout_tools VALUES ('u','planner','seed','get_run_context');
      INSERT INTO plugins VALUES ('p','tools','Tools','authored',NULL,1);
      INSERT INTO mcp_servers VALUES ('mine','tools-docs','owner',NULL,1,'p');
      INSERT INTO mcp_server_versions VALUES ('mine',1,'http','{}',30000,'https://example.org','[]','owner',NULL,NULL,1);
      INSERT INTO mcp_server_secrets VALUES ('mine','DOCS','owner-ref','https://example.org',1);
      INSERT INTO mcp_tool_listings VALUES ('saved','mine',1,'https://example.org','listed','[]',1,1),
        ('unreviewed','mine',1,'https://example.org','runner','[]',2,NULL),
        ('seed-list','seed',1,'builtin:software-factory','runner','[]',3,3);
    `);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.prepare('SELECT * FROM run_defaults').get()).toEqual({
      user_id: 'u', work_mode: null, planner_model: 'planner', implementer_model: 'implementer',
      reviewer_model: 'reviewer', merger_model: 'merger', updated_at: 11,
    });
    expect(db.prepare('SELECT work_mode, activity_finalized_at FROM runs').get())
      .toEqual({ work_mode: 'factory_managed', activity_finalized_at: 500 });
    expect(db.prepare('SELECT id, work_mode FROM run_sessions').get()).toEqual({ id: 'session', work_mode: 'factory_managed' });
    db.exec(`INSERT INTO run_activity_events (run_id,runtime_source,event_id,sdk_type,category,level,status,title,payload_json,occurred_at)
      VALUES ('run','engine','new','engine.ended','lifecycle',1,'info','Ended','{}',3)`);
    expect(db.prepare('SELECT seq FROM run_activity_events ORDER BY seq').pluck().all()).toEqual([1, 3]);
    expect(db.prepare('SELECT id,owner_plugin_id FROM mcp_servers').all()).toEqual([{ id: 'mine', owner_plugin_id: 'p' }]);
    expect(db.prepare('SELECT vault_ref FROM mcp_server_secrets').pluck().all()).toEqual(['owner-ref']);
    expect(db.prepare('SELECT id, source, accepted_at FROM mcp_tool_listings ORDER BY rowid').all()).toEqual([
      { id: 'saved', source: 'listed', accepted_at: 1 },
      { id: 'unreviewed', source: 'runner', accepted_at: null },
    ]);
    for (const sql of [
      "INSERT INTO mcp_tool_listings VALUES ('new','mine',1,'https://example.org','runner','[]',4,NULL)",
      "UPDATE mcp_tool_listings SET source='runner' WHERE id='saved'",
      "UPDATE mcp_tool_listings SET accepted_at=4 WHERE id='unreviewed'",
    ]) expect(() => db.exec(sql)).toThrow('read-only');
    expect(db.prepare('SELECT credential_ref FROM identity_retired_credentials ORDER BY 1').pluck().all())
      .toEqual(['flow-ref', 'gateway-ref', 'grant-ref']);
    expect(db.prepare('SELECT id FROM artifact_effects').all()).toEqual([]);
    expect(db.prepare('SELECT runtime FROM job_runs').pluck().get()).toBe('factory_managed');
    expect(db.prepare('SELECT attempts FROM job_pending_completions').pluck().get()).toBe(1);
    for (const sql of [
      "UPDATE run_defaults SET work_mode='byoc'", "UPDATE runs SET work_mode='byoc'",
      "UPDATE run_sessions SET work_mode='byoc'", "UPDATE run_activity_events SET runtime_source='byoc'",
      "UPDATE job_records SET runtime='byoc'", "UPDATE job_runs SET runtime='byoc'",
    ]) expect(() => db.exec(sql)).toThrow('CHECK');
    expect(() => db.exec('UPDATE mcp_server_versions SET timeout_ms=2000')).toThrow('server versions are immutable');
  } finally { db.close(); }
});

it.each([
  [53, 'owned'], [54, 'owned'], [53, 'mirrored'],
] as const)('rechecks v%i hydration evidence only for locally owned runs (%s)', (version, mode) => {
  const db = previousInstallation();
  const head = 'b'.repeat(40);
  try {
    migrate(db, migrations.slice(0, version));
    db.prepare('UPDATE runs SET sync_mode = ?').run(mode);
    db.prepare(`INSERT INTO artifact_branches (
      connection_id,user_id,host,owner_alias,branch_name,state,last_factory_commit_sha,
      last_hydrated_commit_sha,observed_head_sha,etag,created_at,updated_at
    ) VALUES ('c','u','github.com','owner','software-factory-artifacts-owner','ready',?,?,?,'"unchanged"',1,1)`)
      .run(head, head, head);
    if (mode === 'owned') {
      db.exec(`INSERT INTO artifact_metadata_outbox
        (connection_id,user_id,entity_kind,entity_key,repository_path,target_version,next_attempt_at,updated_at)
        VALUES ('c','u','run','run','runs/run.json',2,1,1)`);
    }
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare('SELECT last_factory_commit_sha, last_hydrated_commit_sha, etag FROM artifact_branches').get())
      .toEqual({ last_factory_commit_sha: head, last_hydrated_commit_sha: mode === 'owned' ? null : head, etag: '"unchanged"' });
    expect(db.prepare('SELECT target_version FROM artifact_metadata_outbox').pluck().all()).toEqual(mode === 'owned' ? [2] : []);
  } finally { db.close(); }
});

it('preserves a same-named owner server, its secret and a supported default', () => {
  const db = previousInstallation();
  try {
    db.exec(`
      UPDATE run_defaults SET work_mode='github_managed';
      INSERT INTO mcp_servers VALUES ('mine','software-factory','owner',NULL,1,NULL);
      INSERT INTO mcp_server_versions VALUES ('mine',1,'http','{}',30000,'https://example.org','[]','owner',NULL,NULL,1);
      INSERT INTO mcp_server_secrets VALUES ('mine','DOCS','owner-ref','https://example.org',1);
      INSERT INTO runner_copilot_flows VALUES ('f','machine','u','session','pending','owner-ref',10,2,3);
    `);
    migrate(db);
    expect(db.prepare('SELECT work_mode FROM run_defaults').pluck().get()).toBe('github_managed');
    expect(db.prepare('SELECT id FROM mcp_servers').pluck().all()).toEqual(['mine']);
    expect(db.prepare('SELECT vault_ref FROM mcp_server_secrets').pluck().get()).toBe('owner-ref');
    expect(db.prepare('SELECT credential_ref FROM identity_retired_credentials').pluck().all()).toEqual(['gateway-ref']);
  } finally { db.close(); }
});

it.each([
  ['run', "UPDATE runs SET work_mode='byoc', runner_id='machine'"],
  ['session', "UPDATE run_sessions SET work_mode='byoc'"],
  ['session on a different supported runtime', "UPDATE run_sessions SET work_mode='github_managed'"],
  ['activity', "UPDATE run_activity_events SET runtime_source='byoc'"],
  ['job', "UPDATE job_records SET runtime='byoc'"],
  ['job version', `UPDATE job_versions SET contract_json='{"runtime":"byoc"}'`],
  ['job assignment', `UPDATE job_versions SET contract_json='{"runtime":"factory_managed","skills":["one"],"mcpServers":[]}'`],
  ['execution', "UPDATE job_runs SET runtime='byoc'"],
  ['completion', `UPDATE job_pending_completions SET run_doc_json='{"runtime":"byoc"}'`],
  ['outstanding write', "UPDATE artifact_effects SET state='uncertain'"],
  ['reserved write', "UPDATE artifact_effects SET state='reserved'"],
])('blocks the upgrade and leaves v53 intact: %s', (_, change) => {
  const db = previousInstallation();
  try {
    db.exec(change);
    const history = db.prepare('SELECT r.work_mode AS run, s.work_mode AS session FROM runs r JOIN run_sessions s ON s.run_id=r.id');
    const original = history.all();
    expect(() => migrate(db)).toThrow(/Upgrade blocked: .*previous version/);
    expect(db.pragma('user_version', { simple: true })).toBe(53);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(history.all()).toEqual(original);
    expect(db.prepare('SELECT gateway_key_ref FROM byoc_settings').pluck().get()).toBe('gateway-ref');
    expect(db.prepare('SELECT work_mode FROM run_defaults').pluck().get()).toBe('byoc');
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='identity_retired_credentials'").all()).toEqual([]);
  } finally { db.close(); }
});

const RETIRED_TABLES = [
  'task_start_options', 'task_starts', 'task_observations', 'task_controls', 'task_sdk_usage', 'tasks',
  'run_local_session_events',
] as const;
const RETIRED_EFFECT_KINDS = ['create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency'] as const;
const UNKNOWN_EFFECT_STATES = ['in_flight', 'uncertain'] as const;

/** A v55 installation with a row in every table v56 drops. */
function v55Installation() {
  const db = previousInstallation();
  migrate(db, migrations.slice(0, 55));
  db.exec(`
    INSERT INTO tasks (id,connection_id,repo_id,requester_id,repo_identity_id,copilot_identity_id,work_item_key,
      start_request_id,runtime_kind,runtime_scope,state,created_at,updated_at)
      VALUES ('task','c','r','u','i','i','7','start','github_cloud','org/repo','completed',1,1);
    INSERT INTO task_starts VALUES ('task','hash',1,'account');
    INSERT INTO task_start_options VALUES ('task','model',NULL);
    INSERT INTO task_observations (task_id,session_state) VALUES ('task','completed');
    INSERT INTO task_controls VALUES ('control','task','stop','hash','binding','stop',NULL,'confirmed');
    INSERT INTO task_sdk_usage VALUES ('task','session','org/repo','account',1,1,1,NULL);
    INSERT INTO run_local_session_events (run_id,session_row_id,kind,payload_json,occurred_at)
      VALUES ('run','session','status','{}',1);
  `);
  return db;
}

function insertEffect(db: SQLite.Database, kind: string, state: string, runId = 'run') {
  db.prepare(`INSERT INTO run_effects (id,run_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
    VALUES (?,?,?,?,?,?,1,1,1,1)`)
    .run(`${runId}:${kind}:${state}`, runId, kind, state, state, state === 'confirmed' ? 'ref' : null);
}

function contents(db: SQLite.Database, tables?: readonly string[]) {
  const names = tables ?? db.prepare<[], string>("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").pluck().all();
  return Object.fromEntries(names.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
}

it('v56 drops retired tables and cleans cached issues', () => {
  const db = v55Installation();
  const kept = ['runs', 'run_sessions', 'run_activity_events'];
  try {
    db.exec(`
      INSERT INTO repository_sources VALUES ('c','work_items',1,'rev',1,0), ('c','pull_requests',1,'rev',1,0);
      INSERT INTO repository_rows VALUES ('c','work_items','open',0,'{"key":"7","taskId":null}'),
        ('c','work_items','closed',0,'{"key":"8","taskId":"old"}'), ('c','pull_requests','open',0,'{"key":"9","taskId":"kept"}');
      INSERT INTO repository_issue_updates VALUES
        ('done','u','c','7','done','hash',1,'confirmed','ref','{"issue":{"key":"7","taskId":null}}',NULL,1,1),
        ('lost','u','c','7','lost','hash',1,'uncertain',NULL,NULL,'PROVIDER_ERROR',1,1);
    `);
    const before = contents(db, kept);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(56);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all();
    for (const name of RETIRED_TABLES) expect(tables).not.toContain(name);
    expect(db.prepare('SELECT payload FROM repository_rows ORDER BY source DESC, view_state DESC').pluck().all())
      .toEqual(['{"key":"7"}', '{"key":"8"}', '{"key":"9","taskId":"kept"}']);
    expect(db.prepare('SELECT id, state, result_json FROM repository_issue_updates ORDER BY id').all()).toEqual([
      { id: 'done', state: 'confirmed', result_json: '{"issue":{"key":"7"}}' },
      { id: 'lost', state: 'uncertain', result_json: null },
    ]);
    expect(contents(db, kept)).toEqual(before);
  } finally { db.close(); }
});

it('v56 drops old tasks and settled multi-PR effects', () => {
  const db = v55Installation();
  try {
    for (const kind of RETIRED_EFFECT_KINDS) for (const state of ['confirmed', 'failed']) insertEffect(db, kind, state);
    insertEffect(db, 'post_comment', 'uncertain');
    const live = db.prepare("SELECT * FROM run_effects WHERE kind='post_comment'").all();
    migrate(db);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='tasks'").all()).toEqual([]);
    expect(db.prepare('SELECT * FROM run_effects').all()).toEqual(live);
  } finally { db.close(); }
});

it('v56 raises the snapshot version once for each owned run whose retired effects it deletes', () => {
  const db = v55Installation();
  try {
    const columns = db.prepare("SELECT name FROM pragma_table_info('runs') WHERE name NOT IN ('id','sync_mode','work_item_key')").pluck().all();
    const addRun = db.prepare(`INSERT INTO runs (id,sync_mode,work_item_key,${columns.join()})
      SELECT ?,?,?,${columns.join()} FROM runs WHERE id='run'`);
    for (const [id, mode] of [['several', 'owned'], ['live', 'owned'], ['none', 'owned'], ['mirrored', 'mirrored']] as const) addRun.run(id, mode, id);
    db.prepare('UPDATE runs SET snapshot_version=4, synced_snapshot_version=4, remote_blob_sha=?').run('a'.repeat(40));
    insertEffect(db, 'create_issue', 'confirmed');
    for (const kind of RETIRED_EFFECT_KINDS) insertEffect(db, kind, 'failed', 'several');
    insertEffect(db, 'post_comment', 'confirmed', 'live');
    insertEffect(db, 'create_issue', 'confirmed', 'mirrored');
    const others = db.prepare(`SELECT id,sync_mode,work_item_key,${columns.filter((name) => name !== 'snapshot_version').join()} FROM runs ORDER BY id`);
    const before = others.all();
    migrate(db);
    expect(db.prepare('SELECT id,snapshot_version FROM runs ORDER BY id').raw().all())
      .toEqual([['live', 4], ['mirrored', 4], ['none', 4], ['run', 5], ['several', 5]]);
    expect(others.all()).toEqual(before);
  } finally { db.close(); }
});

it.each(RETIRED_EFFECT_KINDS.flatMap((kind) => UNKNOWN_EFFECT_STATES.flatMap((state) => ([
  [kind, state, 'the write is settled', "UPDATE run_effects SET state='failed'"],
  [kind, state, 'the run is stopped', "UPDATE runs SET state='stopped'"],
] as const))))('v56 leaves v55 untouched while an unfinished run has %s (%s), until %s', (kind, state, _, resolve) => {
  const db = v55Installation();
  try {
    db.exec("UPDATE runs SET state='working', snapshot_version=4");
    insertEffect(db, kind, state);
    const schema = db.prepare('SELECT * FROM sqlite_schema');
    const before = { schema: schema.all(), rows: contents(db) };
    expect(() => migrate(db)).toThrow(/Upgrade blocked: .*previous version/);
    expect(() => migrate(db)).toThrow(expect.toSatisfy(isBlockedUpgrade));
    expect(db.pragma('user_version', { simple: true })).toBe(55);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect({ schema: schema.all(), rows: contents(db) }).toEqual(before);
    db.exec(resolve);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare('SELECT id FROM run_effects').all()).toEqual([]);
    expect(db.prepare('SELECT snapshot_version FROM runs').pluck().get()).toBe(5);
  } finally { db.close(); }
});

it.each([
  ...SQL_TERMINAL_RUN_STATES.map((state) => ['owned', state, UNKNOWN_EFFECT_STATES, 5] as const),
  ['mirrored', 'completed', UNKNOWN_EFFECT_STATES, 4],
  ['mirrored', 'working', UNKNOWN_EFFECT_STATES, 4],
  ['owned', 'working', ['reserved'], 5],
] as const)('v56 deletes writes nobody can settle: %s %s run, %j', (mode, runState, effectStates, version) => {
  const db = v55Installation();
  try {
    db.prepare('UPDATE runs SET sync_mode=?, state=?, snapshot_version=4').run(mode, runState);
    for (const kind of RETIRED_EFFECT_KINDS) for (const state of effectStates) insertEffect(db, kind, state);
    migrate(db);
    expect(db.prepare('SELECT id FROM run_effects').all()).toEqual([]);
    expect(db.prepare('SELECT state, snapshot_version FROM runs').get()).toEqual({ state: runState, snapshot_version: version });
  } finally { db.close(); }
});

it('stops a v53 upgrade at v55 with the unsettled effect kept, where the v53 build cannot open it', () => {
  const db = previousInstallation();
  try {
    db.exec("UPDATE runs SET state='working'");
    insertEffect(db, 'create_issue', 'uncertain');
    const effects = db.prepare('SELECT * FROM run_effects');
    const before = effects.all();
    expect(() => migrate(db)).toThrow(expect.toSatisfy(isBlockedUpgrade));
    expect(db.pragma('user_version', { simple: true })).toBe(55);
    expect(effects.all()).toEqual(before);
    expect(() => migrate(db, migrations.slice(0, 53))).toThrow('newer image');
  } finally { db.close(); }
});

it('v56 gives rounds saved before checkpoints one, and leaves every other board alone', () => {
  const db = migrated(55);
  const board = db.prepare(`INSERT INTO issue_brainstorms (id,owner_id,connection_id,generation,provider,repository_id,account_id,
    title,seed,roster,state,sequence,guidance_sequence,round,remaining,version,problem,updated_at)
    VALUES (?,'o','c',1,'github','r','a','Orders','{}','[{},{},{}]',?,30,10,?,0,4,'DRAFT_TIMEOUT',1)`);
  const propose = (id: string, posts: [sequence: number, peer: number][], round = 2) => {
    const post = db.prepare("INSERT INTO issue_brainstorm_posts VALUES (?,?,?,?,4,'proposal','Proposal',1)");
    for (const [sequence, peer] of posts) post.run(id, sequence, round, peer);
  };
  try {
    const full: [number, number][] = [[11, 1], [12, 2], [13, 3]];
    for (const [id, state] of [['a', 'paused'], ['b', 'discussing'], ['c', 'paused'], ['d', 'discussing'], ['checkpoint', 'paused'],
      ['drafted', 'paused'], ['guided', 'paused'], ['guided-live', 'discussing'], ['archived', 'archived'], ['ready', 'ready'], ['published', 'published']] as const) board.run(id, state, 2);
    board.run('unstarted', 'paused', 0);
    board.run('first', 'paused', 1);
    propose('first', full, 1);
    for (const id of ['a', 'b', 'checkpoint', 'drafted', 'archived', 'ready', 'published']) propose(id, full);
    // Three answers, but peer 2 gave two of them.
    propose('c', [[11, 2], [12, 2], [13, 3]]);
    for (const id of ['guided', 'guided-live']) propose(id, [[7, 1], [8, 2], [9, 3]]);
    // Guidance is stored in the round it replaces, so it supersedes only the last two boards' current round.
    db.exec(`INSERT INTO issue_brainstorm_posts VALUES ('d',11,1,1,3,'proposal','Earlier round',1),
        ('a',1,0,NULL,NULL,'idea','Orders',1), ('first',1,0,NULL,NULL,'idea','Orders',1),
        ('a',10,1,NULL,3,'guidance','All pages',1), ('first',10,0,NULL,NULL,'guidance','All pages',1),
        ('guided',10,2,NULL,4,'guidance','All pages',1), ('guided-live',10,2,NULL,4,'guidance','All pages',1);
      INSERT INTO issue_brainstorm_versions VALUES ('drafted',4,2,10,'{}','digest'), ('a',4,1,1,'{}','digest');
      INSERT INTO issue_brainstorm_rounds VALUES ('checkpoint',2,10,3,'source',2,'propose',1), ('a',1,1,3,'source',1,'complete',0);
      INSERT INTO issue_brainstorm_steps VALUES ('checkpoint',2,'propose',1,'submitted',0,NULL,11);`);
    const kept = ['issue_brainstorms', 'issue_brainstorm_posts', 'issue_brainstorm_versions', 'issue_brainstorm_votes',
      'issue_brainstorm_requests', 'issue_brainstorm_publications'];
    const before = contents(db, kept);
    const rounds = db.prepare('SELECT * FROM issue_brainstorm_rounds').all();
    migrate(db);
    expect(contents(db, kept)).toEqual(before);
    const added = { round: 2, guidance_sequence: 10, base_version: 4, context_digest: '', attempt: 1, corrections: 0 };
    const upgraded = db.prepare("SELECT * FROM issue_brainstorm_rounds WHERE context_digest='' ORDER BY board_id").all();
    expect(upgraded).toEqual([
      { ...added, board_id: 'a', stage: 'verdict' }, { ...added, board_id: 'archived', stage: 'verdict' },
      { ...added, board_id: 'b', stage: 'verdict' }, { ...added, board_id: 'c', stage: 'propose' },
      { ...added, board_id: 'd', stage: 'propose' }, { ...added, board_id: 'first', round: 1, stage: 'verdict' },
    ]);
    expect(db.prepare("SELECT * FROM issue_brainstorm_rounds WHERE context_digest<>''").all()).toEqual(rounds);
    expect(db.prepare(`SELECT board_id || ':' || stage || ':' || peer || ':' || status || ':' || post_sequence
      FROM issue_brainstorm_steps ORDER BY board_id,peer`).pluck().all()).toEqual([
      ...full.map(([sequence, peer]) => `a:propose:${peer}:submitted:${sequence}`),
      ...full.map(([sequence, peer]) => `archived:propose:${peer}:submitted:${sequence}`),
      ...full.map(([sequence, peer]) => `b:propose:${peer}:submitted:${sequence}`),
      'c:propose:2:submitted:12', 'c:propose:3:submitted:13', 'checkpoint:propose:1:submitted:11',
      ...full.map(([sequence, peer]) => `first:propose:${peer}:submitted:${sequence}`),
    ]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it('v56 turns each sign-in claim into its portal identity without moving or adding an owner', () => {
  const db = migrated(55);
  try {
    db.exec(`
      INSERT INTO users VALUES ('ada'), ('bob'), ('cy'), ('dee'), ('eve');
      INSERT INTO identities (id,user_id,provider,issuer,subject,display_name,avatar_url,login) VALUES
        ('1','ada','github','github.com','42','Ada','https://example.org/a.png','ada'),
        ('2','bob','github','tenant.ghe.com','42','',NULL,NULL),
        ('3','cy','github','github.com','43','Cy',NULL,'cy'), ('4','dee','github','portal:github.com','43','Dee',NULL,'dee'),
        ('5','eve','github','github.com','44','Eve',NULL,'eve');
      INSERT INTO legacy_portal_claims VALUES ('1'), ('2'), ('3');
    `);
    const identities = db.prepare('SELECT * FROM identities ORDER BY rowid');
    const before = identities.all();
    const kept = ['users', 'management_owner', 'delegated_grants', 'portal_sessions'];
    const others = contents(db, kept);
    migrate(db);
    const uuid = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const after = identities.all();
    expect(after).toEqual([
      ...before,
      { id: uuid, user_id: 'ada', provider: 'github', issuer: 'portal:github.com', subject: '42',
        display_name: 'Ada', avatar_url: 'https://example.org/a.png', login: 'ada' },
      { id: uuid, user_id: 'bob', provider: 'github', issuer: 'portal:tenant.ghe.com', subject: '42',
        display_name: '', avatar_url: null, login: null },
    ]);
    expect(contents(db, kept)).toEqual(others);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_portal_claims'").get()).toBeUndefined();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(hasCurrentSchema(db)).toBe(true);
  } finally { db.close(); }
});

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

it('restores a v52 backup without turning saved proposals or draft votes into idea verdicts', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'factory-brainstorm-upgrade-'));
  const file = join(directory.path, 'factory.sqlite');
  let db = migrated(52);
  try {
    const insert = db.prepare(`INSERT INTO issue_brainstorms VALUES
      (?,'o','c',1,'github','r','a','Orders','{}','[{},{},{},{},{}]',?,30,18,9,0,1,NULL,1)`);
    for (const state of ['ready', 'paused', 'archived', 'publishing', 'published']) insert.run(state, state);
    db.exec(`INSERT INTO issue_brainstorm_versions VALUES ('ready',1,8,18,'{}','digest');
      INSERT INTO issue_brainstorm_versions VALUES ('paused',1,8,1,'{}','digest');
      INSERT INTO issue_brainstorm_requests VALUES ('o','create','fingerprint','publishing',30);
      INSERT INTO issue_brainstorm_publications VALUES ('publishing','effect',1,'in_flight',NULL,1);
      INSERT INTO issue_brainstorm_publications VALUES ('published','receipt',1,'confirmed','{}',1)`);
    for (let peer = 1; peer <= 5; peer++) {
      db.prepare("INSERT INTO issue_brainstorm_votes VALUES ('ready',1,18,?,'agree','Checked')").run(peer);
      db.prepare("INSERT INTO issue_brainstorm_posts VALUES ('paused',?,9,?,1,'proposal','Proposal',1)").run(20 + peer, peer);
    }
    await db.backup(file);
    db.close();
    db = openDatabase(file);
    expect(db.pragma('user_version', { simple: true })).toBe(52);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare('SELECT board_id, stage FROM issue_brainstorm_rounds ORDER BY board_id').all())
      .toEqual([{ board_id: 'archived', stage: 'propose' }, { board_id: 'paused', stage: 'verdict' }]);
    expect(db.prepare('SELECT DISTINCT stage, status FROM issue_brainstorm_steps').all()).toEqual([{ stage: 'propose', status: 'submitted' }]);
    expect(db.prepare('SELECT count(*) FROM issue_brainstorms WHERE display_name IS NULL').pluck().get()).toBe(5);
    expect(db.prepare('SELECT count(*) FROM issue_brainstorm_posts').pluck().get()).toBe(5);
    expect(db.prepare('SELECT count(*) FROM issue_brainstorm_votes').pluck().get()).toBe(5);
    expect(db.prepare("SELECT version FROM issue_brainstorm_versions WHERE board_id='paused'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT board_id FROM issue_brainstorm_requests WHERE request_id='create'").pluck().get()).toBe('publishing');
    expect(db.prepare('SELECT state FROM issue_brainstorm_publications ORDER BY state').pluck().all()).toEqual(['confirmed','in_flight']);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); directory.remove(); }
});

it('upgrades v51 brainstorms without losing a ballot, request or unresolved publication', () => {
  const db = migrated(51);
  try {
    db.exec(`
      INSERT INTO issue_brainstorms VALUES
        ('b','o','c',1,'github','r','a','Orders','{}','[{},{}]','uncertain',4,1,1,2,1,NULL,1);
      INSERT INTO issue_brainstorm_posts VALUES ('b',3,1,2,1,'agree','Checked',1);
      INSERT INTO issue_brainstorm_versions VALUES ('b',1,1,1,'{}','digest');
      INSERT INTO issue_brainstorm_votes VALUES ('b',1,1,2,'agree','Checked');
      INSERT INTO issue_brainstorm_requests VALUES ('o','approve','fp','b',4);
      INSERT INTO issue_brainstorm_publications VALUES ('b','effect',1,'uncertain',NULL,1);
    `);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare(`SELECT b.roster,p.text,v.verdict,r.request_id,e.effect_id,e.state
      FROM issue_brainstorms b JOIN issue_brainstorm_posts p ON p.board_id=b.id
      JOIN issue_brainstorm_votes v USING(board_id,version,peer)
      JOIN issue_brainstorm_requests r USING(board_id)
      JOIN issue_brainstorm_publications e USING(board_id)`).get()).toEqual({
      roster: '[{},{}]', text: 'Checked', verdict: 'agree', request_id: 'approve', effect_id: 'effect', state: 'uncertain',
    });
    const resize = db.prepare('UPDATE issue_brainstorms SET roster=? WHERE id=?');
    resize.run(JSON.stringify(Array(20).fill({})), 'b');
    db.exec(`
      INSERT INTO issue_brainstorm_posts VALUES ('b',5,1,20,1,'object','Check pagination',2);
      INSERT INTO issue_brainstorm_votes VALUES ('b',1,1,20,'object','Check pagination');
    `);
    expect(() => resize.run(JSON.stringify(Array(21).fill({})), 'b')).toThrow('CHECK');
    expect(() => db.exec('UPDATE issue_brainstorm_votes SET peer=21 WHERE peer=20')).toThrow('CHECK');
    expect(() => db.exec('UPDATE issue_brainstorm_posts SET peer=21 WHERE peer=20')).toThrow('CHECK');
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally { db.close(); }
});

it.each([45, 46, 48, 49, 50])('upgrades v%s without guessing hosted connector authorization', (version) => {
  const db = migrated(version);
  try {
    db.exec(`
      INSERT INTO users VALUES ('owner');
      INSERT INTO identities(id,user_id,provider,issuer,subject)
        VALUES ('actor','owner','github','tenant.ghe.com','42');
      INSERT INTO repositories(id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('repo','github','tenant.ghe.com','team','101','https://tenant.ghe.com/team/repository');
      INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at)
        VALUES ('connection','repo','owner','actor',1);
    `);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    for (const table of ['identity_grant_bindings', 'connector_profiles', 'repo_connector_bindings', 'identity_linked_flows', 'run_local_history', 'issue_brainstorms']) {
      expect(db.prepare(`SELECT count(*) AS total FROM ${table}`).get()).toEqual({ total: 0 });
    }
    expect(db.prepare('SELECT identity_id,generation FROM repo_connections WHERE id=?').get('connection'))
      .toEqual({ identity_id: 'actor', generation: 1 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.exec('DROP INDEX connector_profiles_by_owner');
    expect(hasCurrentSchema(db)).toBe(false);
  } finally {
    db.close();
  }
});

it('upgrades a hosted repository without inventing local or delegated access', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 1));
    db.exec(`
      INSERT INTO users VALUES ('owner');
      INSERT INTO identities VALUES ('actor','owner','github','github.com','100');
      INSERT INTO repositories VALUES ('repo','github','github.com','org','1','https://github.com/org/app');
      INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at) VALUES ('c','repo','owner','actor',1);
    `);
    migrate(db);
    expect(db.prepare('SELECT repo_id, identity_id FROM repo_connections').get())
      .toEqual({ repo_id: 'repo', identity_id: 'actor' });
    expect(db.prepare("SELECT provider, canonical_url FROM repositories WHERE id='repo'").get())
      .toEqual({ provider: 'github', canonical_url: 'https://github.com/org/app' });
    expect(db.prepare('SELECT * FROM local_git_bindings').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM delegated_grants').all()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(() => db.prepare("INSERT INTO identities(id,user_id,provider,issuer,subject) VALUES ('x','owner','local_git','local','1')").run()).toThrow();
  } finally { db.close(); }
});

it('upgrades existing sessions without inventing model provenance', () => {
  const db = migrated(20);
  try {
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const column = db.prepare("SELECT name FROM pragma_table_info('run_sessions') WHERE name = 'model_source'").get();
    expect(column).toEqual({ name: 'model_source' });
    const visualColumn = db.prepare("SELECT name FROM pragma_table_info('management_settings') WHERE name = 'visual_evidence_enabled'").get();
    expect(visualColumn).toEqual({ name: 'visual_evidence_enabled' });
  } finally { db.close(); }
});

it('upgrades the prior runs schema with the Insights window index', () => {
  const db = migrated(25);
  try {
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='run_sessions_insights_window'").get())
      .toEqual({ sql: 'CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id)' });
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='run_cost_checkpoints_by_session'").get())
      .toEqual({ sql: 'CREATE INDEX run_cost_checkpoints_by_session ON run_cost_checkpoints(run_id, run_session_id)' });
  } finally { db.close(); }
});

it('upgrades the Insights indexes for scoped streaming reads', () => {
  const db = migrated(26);
  try {
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='runs_insights_scope'").get())
      .toEqual({ sql: 'CREATE INDEX runs_insights_scope ON runs(requester_id, connection_id, repo_id, id)' });
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='run_sessions_insights_scope'").get())
      .toEqual({ sql: 'CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at))' });
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='run_sessions_insights_order'").get())
      .toEqual({ sql: 'CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at)' });
  } finally { db.close(); }
});

it('migration 28 adds nullable login column to identities without altering existing rows', () => {
  const db = migrated(27);
  try {
    db.exec("INSERT INTO users VALUES ('u1')");
    db.exec("INSERT INTO identities (id,user_id,provider,issuer,subject,display_name) VALUES ('i1','u1','github','portal:github.com','42','Alex Olariu')");
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM pragma_table_info('identities') WHERE name = 'login'").get())
      .toEqual({ name: 'login' });
    expect(db.prepare("SELECT display_name, login FROM identities WHERE id = 'i1'").get())
      .toEqual({ display_name: 'Alex Olariu', login: null });
  } finally { db.close(); }
});

it('migration 29 creates artifact_branches, artifact_effects, and the unsettled index', () => {
  const db = migrated(28);
  try {
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'artifact_effects_unsettled'").get())
      .toEqual({ name: 'artifact_effects_unsettled' });
  } finally { db.close(); }
});

it('migration 32 creates job cache, instance meta, and effect ledger tables', () => {
  const db = migrated(31);
  try {
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);

    const tables = db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'job_%' ORDER BY name",
    ).all().map(({ name }) => name);
    expect(tables).toEqual([
      'job_branch_sync',
      'job_draft_publish_effects',
      'job_github_launch_effects',
      'job_instance_meta',
      'job_pending_completions',
      'job_records',
      'job_runs',
      'job_versions',
    ]);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'job_runs_active'").get())
      .toEqual({ name: 'job_runs_active' });

    expect(() => db.exec("INSERT INTO job_instance_meta (id, instance_id, created_at) VALUES (2, 'inst-0123abcd', 1)"))
      .toThrow('CHECK');
    db.exec("INSERT INTO job_instance_meta (id, instance_id, created_at) VALUES (1, 'inst-0123abcd', 1)");

    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    `);
    const sha = 'a'.repeat(40);
    const hash = 'b'.repeat(64);
    expect(() => db.exec(`INSERT INTO job_records VALUES (
      'c1','u1','daily','${sha}','Daily','','deleted',1,'0 7 * * *','UTC','main','gpt-5','medium',
      'factory_managed','[]','[]','report_only','2026-12-10T07:00:00Z','2026-12-10T07:00:00Z',NULL,NULL,NULL
    )`)).toThrow('CHECK');
    expect(() => db.exec(`INSERT INTO job_records VALUES (
      'c1','u1','daily','${sha}','Daily','','active',1,'0 7 * * *','UTC','main','gpt-5','medium',
      'factory_managed','[]','[]','report_only','2026-12-10T07:00:00Z','2026-12-10T07:00:00Z',NULL,'PROVIDER_ERROR',NULL
    )`)).toThrow('CHECK');
    db.exec(`INSERT INTO job_pending_completions (
      connection_id,user_id,job_id,run_key,run_doc_json,attempts,created_at,updated_at
    ) VALUES ('c1','u1','daily','sched-20261210T0700Z','{}',0,1,1)`);
    expect(() => db.exec(`INSERT INTO job_pending_completions (
      connection_id,user_id,job_id,run_key,run_doc_json,attempts,created_at,updated_at
    ) VALUES ('c1','u1','daily','sched-20261210T0701Z','{}',-1,1,1)`)).toThrow('CHECK');
    expect(() => db.exec(`INSERT INTO job_runs VALUES (
      'c1','daily','sched-20261210T0700Z','${sha}',1,'schedule',NULL,1,'inst-0123abcd',
      '2026-12-10T07:45:00Z','2026-12-10T07:00:00Z',NULL,0,'factory_managed','gpt-5','medium',
      'report_only',NULL,'running','',NULL,NULL,NULL,NULL,'[]'
    )`)).toThrow('CHECK');
    db.exec(`INSERT INTO job_draft_publish_effects (
      id,user_id,connection_id,job_id,run_key,draft_id,request_id,request_hash,state,created_at,updated_at
    ) VALUES ('e1','u1','c1','daily','sched-20261210T0700Z','draft-1','req-1','${hash}','in_flight',1,1)`);
    expect(() => db.exec(`INSERT INTO job_draft_publish_effects (
      id,user_id,connection_id,job_id,run_key,draft_id,request_id,request_hash,state,created_at,updated_at
    ) VALUES ('e2','u1','c1','daily','sched-20261210T0700Z','draft-2','req-1','${hash}','in_flight',1,1)`)).toThrow('UNIQUE');
    expect(() => db.exec(`INSERT INTO job_draft_publish_effects (
      id,user_id,connection_id,job_id,run_key,draft_id,request_id,request_hash,state,created_at,updated_at
    ) VALUES ('e3','u1','c1','daily','sched-20261210T0700Z','draft-1','req-2','${hash}','in_flight',1,1)`)).toThrow('UNIQUE');
    db.exec(`INSERT INTO job_github_launch_effects (
      id,user_id,connection_id,job_id,run_key,state,created_at,updated_at
    ) VALUES ('g1','u1','c1','daily','sched-20261210T0700Z','in_flight',1,1)`);
    expect(() => db.exec(`INSERT INTO job_github_launch_effects (
      id,user_id,connection_id,job_id,run_key,state,created_at,updated_at
    ) VALUES ('g2','u1','c1','daily','sched-20261210T0700Z','in_flight',1,1)`)).toThrow('UNIQUE');
  } finally { db.close(); }
});

it('migration 33 creates factory_instance with singleton and length constraints and upgrades from version 32', () => {
  const db = migrated(32);
  try {
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    db.exec("INSERT INTO factory_instance (singleton,instance_id,device_label,created_at,updated_at) VALUES (1,'inst-1','Workstation',1,1)");
    expect(() => db.exec(
      "INSERT INTO factory_instance (singleton,instance_id,device_label,created_at,updated_at) VALUES (2,'inst-2','Other',1,1)",
    )).toThrow('CHECK');
    expect(() => db.exec(
      "UPDATE factory_instance SET instance_id='' WHERE singleton=1",
    )).toThrow('CHECK');
    expect(() => db.exec(
      `UPDATE factory_instance SET instance_id='${'x'.repeat(129)}' WHERE singleton=1`,
    )).toThrow('CHECK');
    expect(() => db.exec(
      "UPDATE factory_instance SET device_label='' WHERE singleton=1",
    )).toThrow('CHECK');
    expect(() => db.exec(
      `UPDATE factory_instance SET device_label='${'x'.repeat(65)}' WHERE singleton=1`,
    )).toThrow('CHECK');
  } finally { db.close(); }
});

it('migration 34 creates work_item_metadata, synced_artifact_blobs, and artifact_metadata_outbox while leaving artifact_effects untouched', () => {
  const db = migrated(33);
  try {
    const artifactEffectsSqlBefore = db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_effects'",
    ).get();
    expect(hasCurrentSchema(db)).toBe(false);

    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO artifact_effects (
        id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path,
        display_name, mime_type, size_bytes, content_digest, host, attempts, state, reserved_at, updated_at
      ) VALUES (
        'eff-1', 'u1', 'c1', 'batch-1', 'attachments', 'put_artifact', 'req-1',
        'software-factory-artifacts-alice', 'attachments/a.png', 'a.png', 'image/png', 100,
        '${'a'.repeat(64)}', 'github.com', 0, 'reserved', 1, 1
      );
    `);

    migrate(db, migrations.slice(0, 34));
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_effects'").get())
      .toEqual(artifactEffectsSqlBefore);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'artifact_metadata_outbox_due'").get())
      .toEqual({ name: 'artifact_metadata_outbox_due' });
    expect(db.prepare("SELECT id, state FROM artifact_effects WHERE id = 'eff-1'").get())
      .toEqual({ id: 'eff-1', state: 'reserved' });

    const sha = 'a'.repeat(40);
    db.exec(`
      INSERT INTO work_item_metadata (
        connection_id, work_item_key, user_id, repo_id, created_in_factory, origin, issue_url, title,
        created_by_device_id, created_by_device_name, draft_meta_json, attachments_json, created_at, updated_at, remote_blob_sha
      ) VALUES (
        'c1', '42', 'u1', 'r1', 1, 'composer', 'https://github.com/org/repo/issues/42', 'Issue title',
        'dev-1', 'Desktop', '{"enhancedWithCopilot":true,"visualEvidenceIncluded":false}', '[]', 100, 100, '${sha}'
      );
      INSERT INTO synced_artifact_blobs (connection_id, repository_path, blob_sha, commit_sha, synced_at)
      VALUES ('c1', 'work-items/42.json', '${sha}', '${sha}', 100);
      INSERT INTO artifact_metadata_outbox (
        connection_id, entity_kind, entity_key, user_id, repository_path, target_version, attempts, last_error_code, next_attempt_at, updated_at
      ) VALUES ('c1', 'work_item', '42', 'u1', 'work-items/42.json', 1, 0, NULL, 100, 100);
    `);

    expect(() => db.exec(`
      INSERT INTO work_item_metadata (connection_id, work_item_key, user_id, repo_id, created_in_factory, origin, issue_url, title, created_at, updated_at)
      VALUES ('c1', '0', 'u1', 'r1', 1, 'composer', 'https://github.com/org/repo/issues/0', 'Bad key', 1, 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO work_item_metadata (connection_id, work_item_key, user_id, repo_id, created_in_factory, origin, issue_url, title, created_at, updated_at)
      VALUES ('c1', '43', 'u1', 'r1', 2, 'composer', 'https://github.com/org/repo/issues/43', 'Bad flag', 1, 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO work_item_metadata (connection_id, work_item_key, user_id, repo_id, created_in_factory, origin, issue_url, title, created_at, updated_at)
      VALUES ('c1', '44', 'u1', 'r1', 1, 'unknown', 'https://github.com/org/repo/issues/44', 'Bad origin', 1, 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO synced_artifact_blobs (connection_id, repository_path, blob_sha, commit_sha, synced_at)
      VALUES ('c1', '../escape.json', '${sha}', '${sha}', 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO synced_artifact_blobs (connection_id, repository_path, blob_sha, commit_sha, synced_at)
      VALUES ('c1', 'work-items/43.json', 'short', '${sha}', 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO artifact_metadata_outbox (connection_id, entity_kind, entity_key, user_id, repository_path, target_version, next_attempt_at, updated_at)
      VALUES ('c1', 'invalid', '42', 'u1', 'work-items/42.json', 1, 1, 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO artifact_metadata_outbox (connection_id, entity_kind, entity_key, user_id, repository_path, target_version, next_attempt_at, updated_at)
      VALUES ('c1', 'work_item', '43', 'u1', 'runs/43.json', 1, 1, 1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO artifact_metadata_outbox (connection_id, entity_kind, entity_key, user_id, repository_path, target_version, next_attempt_at, updated_at)
      VALUES ('c1', 'run', 'run-1', 'u1', 'runs/run-1.json', 0, 1, 1)
    `)).toThrow('CHECK');

    expect(db.prepare("SELECT name FROM pragma_table_info('artifact_branches') WHERE name = 'last_hydrated_commit_sha'").get())
      .toEqual({ name: 'last_hydrated_commit_sha' });
    db.exec(`
      INSERT INTO artifact_branches (
        connection_id, user_id, host, owner_alias, branch_name, manifest_version, state,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, created_at, updated_at
      ) VALUES ('c1', 'u1', 'github.com', 'alice', 'software-factory-artifacts-alice', 2, 'ready', '${sha}', '${sha}', '${sha}', 1, 1)
    `);
    expect(db.prepare("SELECT last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = 'c1'").get())
      .toEqual({ last_hydrated_commit_sha: null });
    db.exec(`UPDATE artifact_branches SET last_hydrated_commit_sha = '${sha}' WHERE connection_id = 'c1'`);
    expect(db.prepare("SELECT last_hydrated_commit_sha FROM artifact_branches WHERE connection_id = 'c1'").get())
      .toEqual({ last_hydrated_commit_sha: sha });
    expect(() => db.exec("UPDATE artifact_branches SET last_hydrated_commit_sha = 'not-a-sha' WHERE connection_id = 'c1'"))
      .toThrow('CHECK');
  } finally { db.close(); }
});

it('migration 35 adds cross-device ownership columns, scopes active indexes, and permits takeover requests', () => {
  const db = migrated(34);
  try {
    expect(hasCurrentSchema(db)).toBe(false);

    db.exec(`
      INSERT INTO factory_instance (singleton,instance_id,device_label,created_at,updated_at)
        VALUES (1,'inst-local','Alex-Desktop',1,1);
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-existing','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Existing',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,'working',1,1,1);
      INSERT INTO run_requests (requester_id,request_id,kind,fingerprint,run_id,operation_id,created_at)
        VALUES ('u1','req-start','start','fp-1','run-existing','op-1',1);
    `);

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);

    expect(db.prepare(`
      SELECT sync_mode, owner_device_id, owner_device_name, ownership_epoch, snapshot_version,
        synced_snapshot_version, legacy_free_text_redacted, remote_blob_sha
      FROM runs WHERE id = 'run-existing'
    `).get()).toEqual({
      sync_mode: 'owned',
      owner_device_id: 'inst-local',
      owner_device_name: 'Alex-Desktop',
      ownership_epoch: 1,
      snapshot_version: 1,
      synced_snapshot_version: 0,
      legacy_free_text_redacted: 1,
      remote_blob_sha: null,
    });

    const runsDueSql = (db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'runs_due'").get() as { sql: string }).sql;
    expect(runsDueSql).toContain("sync_mode = 'owned'");

    const insertRun = db.prepare<[string, string, string, string]>(`
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,sync_mode,next_poll_at,created_at,updated_at)
      VALUES (?,'u1','c1','r1','i1',1,?,'org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,?,?,1,1,1)
    `);

    insertRun.run('run-mirrored-1', '', 'working', 'mirrored');
    insertRun.run('run-mirrored-2', '', 'planning', 'mirrored');
    expect(db.prepare(`
      SELECT synced_snapshot_version, legacy_free_text_redacted FROM runs WHERE id = 'run-mirrored-1'
    `).get()).toEqual({ synced_snapshot_version: 0, legacy_free_text_redacted: 0 });

    insertRun.run('run-stopping-owned', 'cop-1', 'stopping', 'owned');

    expect(() => insertRun.run('run-owned-dup', 'cop-1', 'working', 'owned')).toThrow('UNIQUE');
    expect(() => insertRun.run('run-owned-dup-2', 'cop-1', 'planning', 'owned')).toThrow('UNIQUE');

    expect(db.prepare("SELECT kind, operation_id FROM run_requests WHERE request_id = 'req-start'").get())
      .toEqual({ kind: 'start', operation_id: 'op-1' });
    db.exec(`
      INSERT INTO run_requests (requester_id,request_id,kind,fingerprint,run_id,operation_id,created_at)
      VALUES ('u1','req-takeover','takeover','fp-2','run-mirrored-1','op-2',2)
    `);
    expect(db.prepare("SELECT kind, operation_id FROM run_requests WHERE request_id = 'req-takeover'").get())
      .toEqual({ kind: 'takeover', operation_id: 'op-2' });
    expect(() => db.exec(`
      INSERT INTO run_requests (requester_id,request_id,kind,fingerprint,run_id,operation_id,created_at)
      VALUES ('u1','req-bad','bogus','fp-3','run-mirrored-1','op-3',3)
    `)).toThrow('CHECK');

    expect(() => db.exec("UPDATE runs SET sync_mode = 'invalid' WHERE id = 'run-existing'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE runs SET ownership_epoch = 0 WHERE id = 'run-existing'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE runs SET snapshot_version = 0 WHERE id = 'run-existing'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE runs SET synced_snapshot_version = -1 WHERE id = 'run-existing'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE runs SET legacy_free_text_redacted = 2 WHERE id = 'run-existing'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE runs SET remote_blob_sha = 'not-a-sha' WHERE id = 'run-existing'")).toThrow('CHECK');
    db.exec(`UPDATE runs SET remote_blob_sha = '${'a'.repeat(40)}' WHERE id = 'run-existing'`);

    db.exec(`
      INSERT INTO run_takeover_intents (
        run_id, requester_id, request_id, fingerprint, expected_epoch, target_epoch,
        expected_blob_sha, target_blob_sha, copilot_account_id, connection_generation,
        intent, clear_guidance, factory_managed_transfer, created_at, updated_at
      ) VALUES (
        'run-mirrored-1', 'u1', 'req-intent-1', 'fp-intent-1', 1, 2,
        '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'cop-1', 1, 'resume', 0, 1, 10, 10
      )
    `);
    expect(() => db.exec(`
      INSERT INTO run_takeover_intents (
        run_id, requester_id, request_id, fingerprint, expected_epoch, target_epoch,
        expected_blob_sha, target_blob_sha, copilot_account_id, connection_generation,
        intent, clear_guidance, factory_managed_transfer, created_at, updated_at
      ) VALUES (
        'run-mirrored-2', 'u1', 'req-bad-epoch', 'fp-bad', 1, 3,
        NULL, '${'b'.repeat(40)}', 'cop-1', 1, 'stop', 0, 0, 10, 10
      )
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO run_takeover_intents (
        run_id, requester_id, request_id, fingerprint, expected_epoch, target_epoch,
        expected_blob_sha, target_blob_sha, copilot_account_id, connection_generation,
        intent, clear_guidance, factory_managed_transfer, created_at, updated_at
      ) VALUES (
        'run-mirrored-2', 'u1', 'req-bad-sha', 'fp-bad', 1, 2,
        NULL, 'not-a-sha', 'cop-1', 1, 'stop', 0, 0, 10, 10
      )
    `)).toThrow('CHECK');
  } finally { db.close(); }
});

it('migration 36 creates run_workspaces, run_local_turns, active turn index, merger_effort, and extends run_effects kinds', () => {
  const db = migrated(35);
  try {
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','factory_managed','gpt-5','auto','auto',0,'working',1,1,1);
      INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
        VALUES ('eff-existing','run-1',NULL,'merge_pull','merge:1:abc','confirmed','merged',1,1,1,1);
    `);
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT merger_effort FROM runs WHERE id='run-1'").get()).toEqual({ merger_effort: null });
    db.exec("UPDATE runs SET merger_effort='high' WHERE id='run-1'");
    expect(db.prepare("SELECT merger_effort FROM runs WHERE id='run-1'").get()).toEqual({ merger_effort: 'high' });
    expect(() => db.exec("UPDATE runs SET merger_effort='' WHERE id='run-1'")).toThrow('CHECK');
    expect(() => db.prepare("UPDATE runs SET merger_effort=? WHERE id='run-1'").run('x'.repeat(33))).toThrow('CHECK');
    expect(db.prepare("SELECT id, kind FROM run_effects WHERE id='eff-existing'").get())
      .toEqual({ id: 'eff-existing', kind: 'merge_pull' });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('run_workspaces','run_local_turns','run_local_turns_active','run_effects_unsettled') ORDER BY name").all())
      .toEqual([
        { name: 'run_effects_unsettled' },
        { name: 'run_local_turns' },
        { name: 'run_local_turns_active' },
        { name: 'run_workspaces' },
      ]);
    for (const kind of ['push_branch', 'create_pull', 'update_pull_body'] as const) {
      db.prepare(`INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
        VALUES (?,?,NULL,?,?,'confirmed','ref-1',1,1,2,2)`).run(`eff-${kind}`, 'run-1', kind, `sub:${kind}`);
    }
    expect(() => db.exec(`INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
      VALUES ('eff-bad','run-1',NULL,'unknown_kind','sub:bad','confirmed','ref-1',1,1,2,2)`)).toThrow('CHECK');
    expect(() => db.exec(`INSERT INTO run_workspaces (run_id,branch_name,workspace_path,state,created_at,updated_at)
      VALUES ('run-1','feat/test','/tmp/ws','bogus',1,1)`)).toThrow('CHECK');
    expect(() => db.exec(`INSERT INTO run_workspaces (run_id,branch_name,workspace_path,base_sha,state,created_at,updated_at)
      VALUES ('run-1','feat/test','/tmp/ws','short','ready',1,1)`)).toThrow('CHECK');
    db.exec(`INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
      VALUES ('s1','run-1',NULL,'planner','factory_managed','gpt-5',1,1,1)`);
    expect(() => db.exec(`INSERT INTO run_local_turns (session_row_id,run_id,pass_kind,base_sha,status,created_at,updated_at)
      VALUES ('s1','run-1','invalid_pass','${'a'.repeat(40)}','queued',1,1)`)).toThrow('CHECK');
    expect(() => db.exec(`INSERT INTO run_local_turns (session_row_id,run_id,pass_kind,base_sha,status,created_at,updated_at)
      VALUES ('s1','run-1','planner_initial','short','queued',1,1)`)).toThrow('CHECK');
  } finally { db.close(); }
});

it('migration 37 adds local session telemetry columns and run_local_session_events table with indexes', () => {
  const db = migrated(36);
  try {
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','factory_managed','gpt-5','auto','auto',0,'working',1,1,1);
      INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
        VALUES ('s1','run-1',NULL,'planner','factory_managed','gpt-5',1,1,1);
      INSERT INTO run_local_turns (session_row_id,run_id,pass_kind,base_sha,status,created_at,updated_at)
        VALUES ('s1','run-1','planner_initial','${'a'.repeat(40)}','running',1,1);
    `);
    migrate(db, migrations.slice(0, 37));

    expect(db.prepare(`SELECT failure_category, error_detail, exit_code, exit_signal, retry_count, tool_call_count,
      failed_tool_count, prompt_summary, last_output_excerpt, status_history_json
      FROM run_local_turns WHERE session_row_id='s1'`).get()).toEqual({
      failure_category: null,
      error_detail: null,
      exit_code: null,
      exit_signal: null,
      retry_count: 0,
      tool_call_count: 0,
      failed_tool_count: 0,
      prompt_summary: null,
      last_output_excerpt: null,
      status_history_json: '[]',
    });

    expect(() => db.exec("UPDATE run_local_turns SET failure_category='bogus' WHERE session_row_id='s1'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE run_local_turns SET retry_count=-1 WHERE session_row_id='s1'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE run_local_turns SET status_history_json='not-json' WHERE session_row_id='s1'")).toThrow('CHECK');

    db.exec("UPDATE run_local_turns SET failure_category='tool_error', exit_code=1, exit_signal='SIGTERM', retry_count=2 WHERE session_row_id='s1'");
    db.exec(`INSERT INTO run_local_session_events (run_id, session_row_id, kind, payload_json, occurred_at)
      VALUES ('run-1', 's1', 'tool_result', '{"toolName":"powershell","success":false}', 100)`);
    expect(() => db.exec(`INSERT INTO run_local_session_events (run_id, session_row_id, kind, payload_json, occurred_at)
      VALUES ('run-1', 's1', 'unknown_kind', '{}', 100)`)).toThrow('CHECK');
    expect(() => db.exec(`INSERT INTO run_local_session_events (run_id, session_row_id, kind, payload_json, occurred_at)
      VALUES ('run-1', 's1', 'error', 'not-json', 100)`)).toThrow('CHECK');
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('run_local_session_events','run_local_session_events_by_run','run_local_session_events_by_session') ORDER BY name").all())
      .toEqual([
        { name: 'run_local_session_events' },
        { name: 'run_local_session_events_by_run' },
        { name: 'run_local_session_events_by_session' },
      ]);
  } finally { db.close(); }
});

it('upgrades a foundation database without losing existing connection IDs or rows', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factory-upgrade-'));
  const db = openDatabase(join(directory, 'data.sqlite'));
  try {
    migrate(db, migrations.slice(0, 1));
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
    migrate(db, migrations.slice(0, 5));
    db.exec(`INSERT INTO management_owner VALUES (1,'github','github.com','42','previous-shared-app');
      INSERT INTO management_settings VALUES (1,9,0)`);
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare('SELECT subject,registration_id FROM management_owner').get()).toEqual({
      subject: '42', registration_id: 'previous-shared-app',
    });
    expect(db.prepare('SELECT version,repository_enabled FROM management_settings').get()).toEqual({ version: 9, repository_enabled: 0 });
  } finally { db.close(); rmSync(directory, { recursive: true }); }
});

it('creates the capability store tables and keeps versions immutable', () => {
  const db = migrated();
  try {
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    db.exec("INSERT INTO skills VALUES ('s','alpha','owner',NULL,1)");
    db.exec(`INSERT INTO skill_versions VALUES ('s',1,'${'a'.repeat(64)}','d',0,'owner',NULL,NULL,1)`);
    expect(() => db.exec("UPDATE skill_versions SET description='x'")).toThrow('skill versions are immutable');
    expect(() => db.exec("INSERT INTO skills VALUES ('t','ALPHA','owner',NULL,1)")).toThrow(/UNIQUE/);
    db.exec("INSERT INTO skill_files VALUES ('s',1,'SKILL.md','text','body')");
    expect(() => db.exec("UPDATE skill_files SET content='x'")).toThrow('skill files are immutable');
    db.exec("INSERT INTO mcp_servers (id,name,origin,archived_at,created_at) VALUES ('m','docs','owner',NULL,1)");
    db.exec("INSERT INTO mcp_server_versions VALUES ('m',1,'http','{}',30000,'https://mcp.example','[]','owner',NULL,NULL,1)");
    expect(() => db.exec('UPDATE mcp_server_versions SET timeout_ms=2000')).toThrow('server versions are immutable');
    expect(() => db.exec("INSERT INTO mcp_servers (id,name,origin,archived_at,created_at) VALUES ('n','DOCS','owner',NULL,1)")).toThrow(/UNIQUE/);
    db.exec("INSERT INTO agents VALUES ('a','planner','builtin',NULL,1)");
    db.exec(`INSERT INTO agent_versions VALUES ('a',1,'${'a'.repeat(64)}','Plans.','planning',NULL,'[]','[]','---\nname: planner\n---\n',0,'release','dev',NULL,'software-factory/agents','agents/defaults/planner.agent.md',NULL,1)`);
    expect(() => db.exec("UPDATE agent_versions SET description='x'")).toThrow('agent versions are immutable');
    expect(() => db.exec("INSERT INTO agents VALUES ('b','PLANNER','owner',NULL,1)")).toThrow(/UNIQUE/);
  } finally {
    db.close();
  }
});

it('migration 40 creates plugin tables, immutability triggers, and mcp_servers.owner_plugin_id', () => {
  const db = migrated(39);
  try {
    db.exec("INSERT INTO mcp_servers (id,name,origin,archived_at,created_at) VALUES ('m-standalone','standalone','owner',NULL,1)");
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT owner_plugin_id FROM mcp_servers WHERE id='m-standalone'").get())
      .toEqual({ owner_plugin_id: null });

    const hash = 'a'.repeat(64);
    db.exec("INSERT INTO plugins VALUES ('p1','acme-kit','Release kit','authored',NULL,1)");
    expect(() => db.exec("INSERT INTO plugins VALUES ('p2','ACME-KIT','Dup','authored',NULL,2)")).toThrow(/UNIQUE/);
    db.exec(`INSERT INTO plugin_versions VALUES ('p1',1,'${hash}','authored',NULL,'Release kit',0,'{"agents":1,"skills":0,"mcpServers":0,"docs":0,"scripts":0,"unsupported":0}','owner',NULL,1)`);
    expect(() => db.exec("UPDATE plugin_versions SET description='changed'")).toThrow('plugin versions are immutable');
    db.exec("INSERT INTO plugin_files VALUES ('p1',1,'plugin.json','100644','text',X'7B7D','manifest')");
    expect(() => db.exec("UPDATE plugin_files SET mode='100755'")).toThrow('plugin files are immutable');
    db.exec("INSERT INTO mcp_servers (id,name,origin,archived_at,created_at,owner_plugin_id) VALUES ('m-owned','acme-kit-tracker','owner',NULL,1,'p1')");
    expect(db.prepare("SELECT owner_plugin_id FROM mcp_servers WHERE id='m-owned'").get()).toEqual({ owner_plugin_id: 'p1' });
    db.exec("DELETE FROM plugins WHERE id='p1'");
    expect(db.prepare("SELECT id FROM mcp_servers WHERE id='m-owned'").get()).toBeUndefined();
  } finally {
    db.close();
  }
});

it('migration 42 adds agent attribution columns to run_local_turns and backfills pre-v42 rows', () => {
  const db = migrated(41);
  try {
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','factory_managed','gpt-5','auto','auto',0,'working',1,1,1);
      INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
        VALUES ('s1','run-1',NULL,'planner','factory_managed','gpt-5',1,1,1);
      INSERT INTO run_local_turns (session_row_id,run_id,pass_kind,base_sha,status,created_at,updated_at)
        VALUES ('s1','run-1','planner_initial','${'a'.repeat(40)}','running',1,1);
    `);
    expect(hasCurrentSchema(db)).toBe(false);

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);

    expect(db.prepare(`
      SELECT agent_package, agent_name, agent_skills_json, agent_scripts_json
      FROM run_local_turns WHERE session_row_id='s1'
    `).get()).toEqual({
      agent_package: null,
      agent_name: null,
      agent_skills_json: '[]',
      agent_scripts_json: '[]',
    });

    db.exec(`
      UPDATE run_local_turns
      SET agent_package='factory-planner',
          agent_name='planner',
          agent_skills_json='["factory-planner"]',
          agent_scripts_json='["validate-plan.mjs"]'
      WHERE session_row_id='s1'
    `);
    expect(db.prepare(`
      SELECT agent_package, agent_name, agent_skills_json, agent_scripts_json
      FROM run_local_turns WHERE session_row_id='s1'
    `).get()).toEqual({
      agent_package: 'factory-planner',
      agent_name: 'planner',
      agent_skills_json: '["factory-planner"]',
      agent_scripts_json: '["validate-plan.mjs"]',
    });

    expect(() => db.exec("UPDATE run_local_turns SET agent_package='' WHERE session_row_id='s1'")).toThrow('CHECK');
    expect(() => db.prepare("UPDATE run_local_turns SET agent_package=? WHERE session_row_id='s1'").run('x'.repeat(65))).toThrow('CHECK');
    expect(() => db.exec("UPDATE run_local_turns SET agent_name='' WHERE session_row_id='s1'")).toThrow('CHECK');
    expect(() => db.prepare("UPDATE run_local_turns SET agent_name=? WHERE session_row_id='s1'").run('x'.repeat(65))).toThrow('CHECK');
    expect(() => db.exec("UPDATE run_local_turns SET agent_skills_json='not-json' WHERE session_row_id='s1'")).toThrow('CHECK');
    expect(() => db.prepare("UPDATE run_local_turns SET agent_skills_json=? WHERE session_row_id='s1'").run(JSON.stringify(['x'.repeat(4097)]))).toThrow('CHECK');
    expect(() => db.exec("UPDATE run_local_turns SET agent_scripts_json='not-json' WHERE session_row_id='s1'")).toThrow('CHECK');
    expect(() => db.prepare("UPDATE run_local_turns SET agent_scripts_json=? WHERE session_row_id='s1'").run(JSON.stringify(['x'.repeat(4097)]))).toThrow('CHECK');
  } finally {
    db.close();
  }
});

it('migration 22 creates runs-owned cost checkpoints and their read index', () => {
  const db = migrated();
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE name IN ('run_session_run_identity','run_cost_checkpoints_by_run') ORDER BY name",
    ).all()).toEqual([{ name: 'run_cost_checkpoints_by_run' }, { name: 'run_session_run_identity' }]);
    expect(db.prepare<[string], { name: string }>(
      'SELECT name FROM pragma_table_info(?) ORDER BY cid',
    ).all('run_cost_checkpoints').map(({ name }) => name)).toEqual([
      'run_id', 'stage', 'run_session_id', 'source', 'source_id', 'ai_credits', 'premium_requests',
      'source_ai_credits', 'source_premium_requests', 'observation_marker', 'created_at', 'updated_at',
    ]);
  } finally {
    db.close();
  }
});

it('migration 23 creates append-only conflict attempt history', () => {
  const db = migrated();
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare<[string], { name: string }>(
      'SELECT name FROM pragma_table_info(?) ORDER BY cid',
    ).all('run_conflict_attempts').map(({ name }) => name)).toEqual([
      'run_id', 'attempt', 'trigger', 'guidance', 'merger_model', 'observed_model', 'expected_base_sha',
      'expected_head_sha', 'state', 'outcome', 'problem_code', 'problem_note', 'created_at', 'updated_at',
    ]);
  } finally {
    db.close();
  }
});

it('migration 25 persists one repository issue update effect per owner request', () => {
  const db = migrated();
  try {
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE name='repository_issue_updates_unsettled'",
    ).get()).toEqual({ name: 'repository_issue_updates_unsettled' });
    expect(db.prepare<[string], { name: string }>(
      'SELECT name FROM pragma_table_info(?) ORDER BY cid',
    ).all('repository_issue_updates').map(({ name }) => name)).toEqual([
      'id', 'requester_id', 'connection_id', 'work_item_key', 'request_id', 'request_hash',
      'connection_generation', 'state', 'provider_ref', 'result_json', 'problem_code', 'created_at', 'updated_at',
    ]);
  } finally { db.close(); }
});

it('indexes tool listings by server and version', () => {
  const db = migrated();
  try {
    const indexes = db.prepare<[], { name: string; tbl_name: string }>(`SELECT name, tbl_name FROM sqlite_schema WHERE type = 'index'
      AND sql IS NOT NULL AND tbl_name = 'mcp_tool_listings' ORDER BY name`).all();
    const columns = (index: string) =>
      db.prepare<[string], { name: string }>('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index).map(({ name }) => name);
    expect(indexes.map(({ name, tbl_name }) => [name, tbl_name, columns(name)])).toEqual([
      ['mcp_tool_listings_by_version', 'mcp_tool_listings', ['server_id', 'listed_version']],
    ]);
  } finally {
    db.close();
  }
});

it('migration 11 adds team runs', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='team_run_repositories'").all()).toEqual([]);
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    `);
    const insertRun = db.prepare<[string, string]>(`INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,
      connection_generation,copilot_account_id,repo_owner,repo_name,provider_repo_id,default_branch,requester_login,
      requester_github_id,work_item_key,parent_issue_number,title,issue_url,work_mode,planner_model,planner_effort,
      implementer_model,reviewer_model,reviewer_same_family,state,next_poll_at,created_at,updated_at)
      VALUES (?,'u1','c1','r1','i1',1,'copilot-1','org','repo','2','main','octocat','42','7',7,'Add search',
        'https://github.com/org/repo/issues/7','factory_managed','claude-opus-4.5','high','gpt-5','claude-sonnet-4.5',0,?,1,1,1)`);
    insertRun.run('run-1', 'working');
    expect(db.prepare("SELECT planner_model,planner_effort FROM runs WHERE id='run-1'").get())
      .toEqual({ planner_model: 'claude-opus-4.5', planner_effort: 'high' });
    const excludedFromUnique = new Set<string>([...SQL_TERMINAL_RUN_STATES, 'stopping']);
    for (const state of SQL_RUN_STATES.filter((candidate) => !excludedFromUnique.has(candidate))) {
      expect(() => insertRun.run(`active-${state}`, state)).toThrow('UNIQUE');
    }
    for (const state of SQL_TERMINAL_RUN_STATES) insertRun.run(`ended-${state}`, state);
    expect(db.prepare('SELECT state FROM runs ORDER BY id').pluck().all()).toEqual([
      'completed', 'failed', 'rejected', 'stopped', 'working',
    ]);
    const insertRevision = db.prepare<[number]>(
      "INSERT INTO run_plan_revisions (run_id,revision,plan_json,created_at) VALUES ('run-1',?,'{}',1)",
    );
    insertRevision.run(3);
    expect(() => insertRevision.run(4)).toThrow('CHECK');
    db.exec("INSERT INTO run_defaults (user_id,work_mode,planner_model,updated_at) VALUES ('u1','factory_managed','gpt-5',1)");
    expect(db.prepare('SELECT planner_model,implementer_model,reviewer_model FROM run_defaults').get())
      .toEqual({ planner_model: 'gpt-5', implementer_model: null, reviewer_model: null });
    db.exec('INSERT INTO management_settings (singleton,version,repository_enabled) VALUES (1,1,1)');
    expect(db.prepare('SELECT team_runs FROM management_settings').get()).toEqual({ team_runs: 'all' });
    db.exec("UPDATE runs SET custom_instructions='Prefer an incremental implementation' WHERE id='run-1'");
    expect(db.prepare('SELECT custom_instructions FROM runs WHERE id=?').get('run-1'))
      .toEqual({ custom_instructions: 'Prefer an incremental implementation' });
    expect(() => db.exec(`UPDATE runs SET custom_instructions='${'x'.repeat(4_001)}' WHERE id='run-1'`)).toThrow('CHECK');
    const updateInstructions = db.prepare('UPDATE runs SET custom_instructions=? WHERE id=?');
    expect(() => updateInstructions.run('safe\u0000unsafe', 'run-1')).toThrow('CHECK');
    expect(() => updateInstructions.run(`\u0000${'x'.repeat(4_001)}`, 'run-1')).toThrow('CHECK');
    updateInstructions.run('🧪'.repeat(4_000), 'run-1');
    expect(() => updateInstructions.run('🧪'.repeat(4_001), 'run-1')).toThrow('CHECK');
  } finally {
    db.close();
  }
});

it('migration 20 adds nullable merger columns without rewriting existing rows', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 19));
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO run_defaults (user_id,planner_model,updated_at) VALUES ('u1','gpt-5',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,'working',1,1,1);
    `);
    migrate(db);
    expect(db.prepare('SELECT merger_model FROM run_defaults WHERE user_id=?').get('u1')).toEqual({ merger_model: null });
    expect(db.prepare('SELECT merger_model FROM runs WHERE id=?').get('run-1')).toEqual({ merger_model: null });
    expect(() => db.prepare("UPDATE runs SET merger_model='' WHERE id='run-1'").run()).toThrow('CHECK');
    expect(() => db.prepare("UPDATE run_defaults SET merger_model=? WHERE user_id='u1'").run('x'.repeat(129)))
      .toThrow('CHECK');
  } finally {
    db.close();
  }
});

it('migration 11 turns team runs on for an instance that already saved its settings', () => {
  const db = new SQLite(':memory:');
  try {
    migrate(db, migrations.slice(0, 10));
    db.exec('INSERT INTO management_settings VALUES (1,4,0)');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT version,repository_enabled,team_runs,visual_evidence_enabled FROM management_settings').get())
      .toEqual({ version: 4, repository_enabled: 0, team_runs: 'all', visual_evidence_enabled: 0 });
  } finally {
    db.close();
  }
});

it('migration 13 allows merge_pull effects while preserving existing run_effects rows', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 12));
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,'ready_for_review',1,1,1);
      INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
        VALUES ('eff-1','run-1',NULL,'mark_ready','ready:33','confirmed','ready',1,1,1,1);
    `);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);
    db.exec(`INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
      VALUES ('eff-2','run-1',NULL,'merge_pull','merge:33:abc','confirmed','merged',1,1,2,2)`);
    expect(db.prepare('SELECT id, kind, subject FROM run_effects ORDER BY id').all()).toEqual([
      { id: 'eff-1', kind: 'mark_ready', subject: 'ready:33' },
      { id: 'eff-2', kind: 'merge_pull', subject: 'merge:33:abc' },
    ]);
  } finally {
    db.close();
  }
});

it('migration 14 adds skipped piece state and retry_guidance while preserving referencing run_sessions and rounds', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 13));
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,'working',1,1,1);
      INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,blocker,updated_at)
        VALUES ('run-1','p1',1,'Piece 1','Scope','[]','[]','implementing','implementer_failed',1);
      INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
        VALUES ('s1','run-1','p1','implementer','github_managed','gpt-5',0,1,1);
      INSERT INTO run_review_rounds (run_id,piece_id,attempt,head_sha,reviewer_session,state,counted,created_at,updated_at)
        VALUES ('run-1','p1',1,'abc','s1','failed',0,1,1);
    `);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(hasCurrentSchema(db)).toBe(true);
    db.exec("UPDATE run_pieces SET state='skipped', blocker=NULL, retry_guidance='Skip signing' WHERE run_id='run-1' AND piece_id='p1'");
    expect(db.prepare("SELECT state, retry_guidance FROM run_pieces WHERE run_id='run-1' AND piece_id='p1'").get())
      .toEqual({ state: 'skipped', retry_guidance: 'Skip signing' });
    expect(db.prepare("SELECT id FROM run_sessions WHERE run_id='run-1'").all()).toEqual([{ id: 's1' }]);
  } finally {
    db.close();
  }
});

it('migration 15 adds the conflict stage without changing existing run data or effects', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 14));
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        pull_number,pull_url,pull_head_sha,state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,33,
        'https://github.com/org/repo/pull/33','abc','ready_for_review',1,1,1);
      INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
        VALUES ('eff-1','run-1',NULL,'merge_pull','merge:33:abc','confirmed','merged',1,1,1,1);
      INSERT INTO run_activity (run_id,piece_id,kind,label,occurred_at)
        VALUES ('run-1',NULL,'state','Ready for review',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        pull_number,pull_url,pull_head_sha,state,next_poll_at,created_at,updated_at)
        VALUES ('run-2','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','8',8,'Other',
        'https://github.com/org/repo/issues/8','factory_managed','gpt-5','auto','auto',0,34,
        'https://github.com/org/repo/pull/34','def','ready_for_review',1,1,1);
    `);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT state FROM runs WHERE id='run-1'").get()).toEqual({ state: 'resolving_conflicts' });
    expect(db.prepare("SELECT id,kind FROM run_effects WHERE run_id='run-1'").all())
      .toEqual([{ id: 'eff-1', kind: 'merge_pull' }]);
    expect(db.prepare("SELECT label FROM run_activity WHERE run_id='run-1' ORDER BY id").all()).toEqual([
      { label: 'Ready for review' }, { label: 'Resolving conflicts' },
    ]);
    expect(db.prepare(`SELECT outcome,max_attempts,expected_head_sha,test_merge_base_sha,test_merge_sha,started_at,deadline_at
      FROM run_conflict_stages WHERE run_id='run-1'`).get()).toMatchObject({
      outcome: 'running', max_attempts: 3, expected_head_sha: 'abc', test_merge_base_sha: null, test_merge_sha: null,
    });
    const stage = db.prepare<[string], { started_at: number; deadline_at: number }>(
      "SELECT started_at,deadline_at FROM run_conflict_stages WHERE run_id=?",
    ).get('run-1') as { started_at: number; deadline_at: number };
    expect(stage.deadline_at - stage.started_at).toBe(1_800_000);
    expect(db.prepare("SELECT state,next_poll_at FROM runs WHERE id='run-1'").get()).toEqual({
      state: 'resolving_conflicts', next_poll_at: stage.started_at,
    });
    expect(db.prepare("SELECT state FROM runs WHERE id='run-2'").get()).toEqual({ state: 'ready_for_review' });
    expect(db.prepare("SELECT pull_draft FROM runs WHERE id='run-1'").get()).toEqual({ pull_draft: null });
    expect(db.prepare("SELECT run_id FROM run_conflict_stages WHERE run_id='run-2'").get()).toBeUndefined();
    db.exec(`INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
      VALUES ('resolver-1','run-1',NULL,'resolver','github_managed','auto',1,1,1)`);
    expect(db.prepare("SELECT role FROM run_sessions WHERE id='resolver-1'").get()).toEqual({ role: 'resolver' });
  } finally {
    db.close();
  }
});

it.each([
  ['null', null],
  ['empty', ''],
  ['overlong', 'x'.repeat(201)],
] as const)('holds an existing merge-ready GitHub run with a %s pull head in attention', (label, head) => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 14));
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
    `);
    const pull = head === null ? { number: null, url: null, head: null } : { number: 33, url: 'https://github.com/o/r/pull/33', head };
    db.prepare(`INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
      repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
      parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
      pull_number,pull_url,pull_head_sha,state,next_poll_at,created_at,updated_at)
      VALUES ('run-${label}','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
      'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,?,?,?,'ready_for_review',1,1,1)`)
      .run(pull.number, pull.url, pull.head);

    migrate(db);

    const runId = `run-${label}`;
    expect(db.prepare("SELECT state,resume_state,attention_code FROM runs WHERE id=?").get(runId)).toEqual({
      state: 'needs_attention', resume_state: 'ready_for_review', attention_code: 'PULL_HEAD_INVALID',
    });
    expect(db.prepare("SELECT run_id FROM run_conflict_stages WHERE run_id=?").get(runId)).toBeUndefined();
    expect(db.prepare("SELECT label FROM run_activity WHERE run_id=? ORDER BY id").all(runId))
      .toEqual([{ label: 'Needs attention: invalid pull head SHA' }]);
  } finally {
    db.close();
  }
});

it('migration 18 persists Copilot API review state and permits review request effects', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db, migrations.slice(0, 14));
    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
        VALUES ('run-1','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Test',
        'https://github.com/org/repo/issues/7','github_managed','gpt-5','auto','auto',0,'working',1,1,1);
      INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,updated_at)
        VALUES ('run-1','p1',1,'Piece','Scope','[]','[]','in_review',1);
      INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
        VALUES ('s1','run-1','p1','reviewer','github_managed','gpt-5',0,1,1);
      INSERT INTO run_review_rounds (run_id,piece_id,attempt,head_sha,reviewer_session,state,counted,created_at,updated_at)
        VALUES ('run-1','p1',1,'abc','s1','posted',0,1,1);
    `);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    db.exec(`UPDATE run_review_rounds SET api_review_status='completed',api_review_head_sha='abc',
      api_review_provider_ref='RR_1',api_review_requested_at=2,api_review_completed_at=3,api_review_finding_count=2
      WHERE run_id='run-1' AND piece_id='p1' AND attempt=1;
      INSERT INTO run_effects (id,run_id,piece_id,kind,subject,state,provider_ref,connection_generation,attempts,reserved_at,updated_at)
      VALUES ('effect-1','run-1','p1','request_copilot_review','copilot-review:43:abc','confirmed','RR_1',1,1,2,2)`);
    expect(db.prepare(`SELECT api_review_status,api_review_head_sha,api_review_provider_ref,api_review_requested_at,
      api_review_completed_at,api_review_reason,api_review_finding_count FROM run_review_rounds`).get()).toEqual({
      api_review_status: 'completed', api_review_head_sha: 'abc', api_review_provider_ref: 'RR_1',
      api_review_requested_at: 2, api_review_completed_at: 3, api_review_reason: null, api_review_finding_count: 2,
    });
  } finally {
    db.close();
  }
});

it('handles foreign_keys disabled, already-applied version jumps, and rejects foreign key violations', () => {
  const noFk = new SQLite(':memory:');
  try {
    noFk.pragma('foreign_keys = OFF');
    migrate(noFk, [{ version: 1, sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY)' }]);
    expect(noFk.pragma('foreign_keys', { simple: true })).toBe(0);
    expect(noFk.pragma('user_version', { simple: true })).toBe(1);
  } finally {
    noFk.close();
  }

  const skipped = new SQLite(':memory:');
  try {
    let reads = 0;
    const racingStep = {
      get version() {
        reads += 1;
        if (reads > 1) skipped.pragma('user_version = 1');
        return 1;
      },
      sql: 'CREATE TABLE should_not_exist (id INTEGER PRIMARY KEY);',
    };
    migrate(skipped, [racingStep]);
    expect(skipped.pragma('user_version', { simple: true })).toBe(1);
    expect(skipped.prepare("SELECT name FROM sqlite_schema WHERE name='should_not_exist'").get()).toBeUndefined();
  } finally {
    skipped.close();
  }

  const brokenFk = new SQLite(':memory:');
  try {
    brokenFk.pragma('foreign_keys = ON');
    expect(() => migrate(brokenFk, [
      {
        version: 1,
        sql: `CREATE TABLE parent (id INTEGER PRIMARY KEY);
              CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));
              INSERT INTO child VALUES (1, 999);`,
      },
    ])).toThrow('Migration violated foreign key constraints.');
  } finally {
    brokenFk.close();
  }
});

it('upgrades v40 database with legacy console and activity rows into run_activity_events', () => {
  const db = migrated(40);
  try {
    expect(hasCurrentSchema(db)).toBe(false);
    expect(db.pragma('user_version', { simple: true })).toBe(40);

    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
      VALUES
        ('run-term','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Terminal local run',
          'https://github.com/org/repo/issues/7','factory_managed','gpt-5','auto','auto',0,'completed',1000,1000,5000),
        ('run-active','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','8',8,'Active github run',
          'https://github.com/org/repo/issues/8','github_managed','gpt-5','auto','auto',0,'working',2000,2000,6000);
      INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,acceptance_checks,depends_on,state,updated_at)
        VALUES ('run-term','p1',1,'Piece 1','Scope','[]','[]','merged',4000);
      INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
      VALUES
        ('s-plan','run-term',NULL,'planner','factory_managed','gpt-5',0,1000,2000),
        ('s-impl','run-term','p1','implementer','factory_managed','gpt-5',0,2000,4500);
      INSERT INTO run_local_session_events (run_id,session_row_id,kind,payload_json,occurred_at)
      VALUES
        ('run-term','s-plan','status','{"status":"running","summary":"Session running"}',1100),
        ('run-term','s-plan','prompt','{"summary":"Plan issue #7 https://api.example.com/v1?access_token=legacy_tok_99&ok=1","detail":"GET https://api.example.com/v1?access_token=legacy_tok_99&ok=1"}',1200),
        ('run-term','s-impl','tool_start','{"toolName":"edit","toolCallId":"tc-1","summary":"Tool edit started"}',2100),
        ('run-term','s-impl','tool_result','{"toolName":"edit","toolCallId":"tc-1","success":true,"summary":"Tool edit succeeded"}',2200),
        ('run-term','s-impl','tool_result','{"toolName":"powershell","toolCallId":"tc-2","success":false,"summary":"Tool powershell failed"}',2300),
        ('run-term','s-impl','permission','{"decision":"approve","summary":"Allowed edit"}',2400),
        ('run-term','s-impl','permission','{"decision":"reject","summary":"Blocked shell"}',2500),
        ('run-term','s-impl','assistant_message','{"summary":"Implemented fix"}',2600),
        ('run-term','s-plan','retry','{"summary":"Retrying after timeout"}',2700),
        ('run-term','s-plan','truncated','{"summary":"Console event limit reached"}',2800),
        ('run-term','s-plan','error','{"summary":"Session crashed","errorCode":"SDK_ERROR"}',2900),
        ('run-term','s-plan','usage','{"summary":"Recorded SDK usage metrics.","aiCredits":1.5}',3000);
      INSERT INTO run_activity (id,run_id,piece_id,kind,label,occurred_at)
      VALUES
        (100,'run-term',NULL,'state','Planning',1500),
        (101,'run-term',NULL,'state','Completed',5000),
        (102,'run-active',NULL,'state','Working',2500);
    `);

    migrate(db);

    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(hasCurrentSchema(db)).toBe(true);

    expect(db.prepare<[], { name: string }>(`
      SELECT name FROM sqlite_schema
      WHERE type = 'index' AND name IN (
        'run_activity_events_by_run', 'run_activity_events_by_run_level', 'run_activity_events_by_session',
        'run_activity_events_dedup', 'run_activity_events_prune', 'runs_pending_activity_finalization'
      )
      ORDER BY name
    `).all().map((row) => row.name)).toEqual([
      'run_activity_events_by_run',
      'run_activity_events_by_run_level',
      'run_activity_events_by_session',
      'run_activity_events_dedup',
      'run_activity_events_prune',
      'runs_pending_activity_finalization',
    ]);

    const termEvents = db.prepare<[string], {
      piece_id: string | null;
      session_row_id: string | null;
      runtime_source: string;
      event_id: string;
      source_version: string | null;
      sdk_type: string;
      category: string;
      level: number;
      status: string;
      title: string;
    }>(`
      SELECT piece_id, session_row_id, runtime_source, event_id, source_version,
        sdk_type, category, level, status, title
      FROM run_activity_events
      WHERE run_id = ?
      ORDER BY seq ASC
    `).all('run-term');

    const planningId = lifecycleActivitySourceVersion({ occurredAt: 1500, kind: 'state', pieceId: null, label: 'Planning' }, 0);
    const completedId = lifecycleActivitySourceVersion({ occurredAt: 5000, kind: 'state', pieceId: null, label: 'Completed' }, 0);
    const workingId = lifecycleActivitySourceVersion({ occurredAt: 2500, kind: 'state', pieceId: null, label: 'Working' }, 0);

    expect(termEvents).toEqual([
      {
        piece_id: null, session_row_id: 's-plan', runtime_source: 'factory_managed',
        event_id: 'legacy-console:1', source_version: 'legacy-console:1',
        sdk_type: 'supervisor.status', category: 'lifecycle', level: 3, status: 'info', title: 'Session running',
      },
      {
        piece_id: null, session_row_id: 's-plan', runtime_source: 'factory_managed',
        event_id: 'legacy-console:2', source_version: 'legacy-console:2',
        sdk_type: 'user.message', category: 'message', level: 3, status: 'info',
        title: 'Plan issue #7 https://api.example.com/v1?access_token=[REDACTED]&ok=1',
      },
      {
        piece_id: null, session_row_id: null, runtime_source: 'engine',
        event_id: planningId, source_version: planningId,
        sdk_type: 'engine.state_changed', category: 'lifecycle', level: 3, status: 'info', title: 'Planning',
      },
      {
        piece_id: 'p1', session_row_id: 's-impl', runtime_source: 'factory_managed',
        event_id: 'tool:tc-1', source_version: 'legacy-console:3',
        sdk_type: 'tool.execution_start', category: 'tool', level: 3, status: 'running', title: 'Tool edit started',
      },
      {
        piece_id: 'p1', session_row_id: 's-impl', runtime_source: 'factory_managed',
        event_id: 'tool:tc-1', source_version: 'legacy-console:4',
        sdk_type: 'tool.execution_complete', category: 'tool', level: 3, status: 'succeeded', title: 'Tool edit succeeded',
      },
      {
        piece_id: 'p1', session_row_id: 's-impl', runtime_source: 'factory_managed',
        event_id: 'tool:tc-2', source_version: 'legacy-console:5',
        sdk_type: 'tool.execution_complete', category: 'tool', level: 1, status: 'failed', title: 'Tool powershell failed',
      },
      {
        piece_id: 'p1', session_row_id: 's-impl', runtime_source: 'factory_managed',
        event_id: 'legacy-console:6', source_version: 'legacy-console:6',
        sdk_type: 'permission.completed', category: 'permission', level: 3, status: 'succeeded', title: 'Allowed edit',
      },
      {
        piece_id: 'p1', session_row_id: 's-impl', runtime_source: 'factory_managed',
        event_id: 'legacy-console:7', source_version: 'legacy-console:7',
        sdk_type: 'permission.completed', category: 'permission', level: 1, status: 'denied', title: 'Blocked shell',
      },
      {
        piece_id: 'p1', session_row_id: 's-impl', runtime_source: 'factory_managed',
        event_id: 'legacy-console:8', source_version: 'legacy-console:8',
        sdk_type: 'assistant.message', category: 'message', level: 3, status: 'info', title: 'Implemented fix',
      },
      {
        piece_id: null, session_row_id: 's-plan', runtime_source: 'factory_managed',
        event_id: 'legacy-console:9', source_version: 'legacy-console:9',
        sdk_type: 'supervisor.retry', category: 'lifecycle', level: 2, status: 'info', title: 'Retrying after timeout',
      },
      {
        piece_id: null, session_row_id: 's-plan', runtime_source: 'factory_managed',
        event_id: 'legacy-console:10', source_version: 'legacy-console:10',
        sdk_type: 'supervisor.events_capped', category: 'lifecycle', level: 2, status: 'info', title: 'Console event limit reached',
      },
      {
        piece_id: null, session_row_id: 's-plan', runtime_source: 'factory_managed',
        event_id: 'legacy-console:11', source_version: 'legacy-console:11',
        sdk_type: 'session.error', category: 'error', level: 1, status: 'failed', title: 'Session crashed',
      },
      {
        piece_id: null, session_row_id: 's-plan', runtime_source: 'factory_managed',
        event_id: 'legacy-console:12', source_version: 'legacy-console:12',
        sdk_type: 'supervisor.usage', category: 'usage', level: 4, status: 'info', title: 'Recorded SDK usage metrics.',
      },
      {
        piece_id: null, session_row_id: null, runtime_source: 'engine',
        event_id: completedId, source_version: completedId,
        sdk_type: 'engine.state_changed', category: 'lifecycle', level: 3, status: 'info', title: 'Completed',
      },
    ]);

    const promptPayload = db.prepare<[], { payload_json: string }>(
      "SELECT payload_json FROM run_activity_events WHERE source_version = 'legacy-console:2'",
    ).get()!.payload_json;
    expect(promptPayload).not.toContain('legacy_tok_99');
    expect(promptPayload).toContain('access_token=[REDACTED]&ok=1');

    const activeEvents = db.prepare<[string], {
      runtime_source: string;
      event_id: string;
      source_version: string | null;
      sdk_type: string;
      category: string;
      level: number;
      status: string;
      title: string;
    }>(`
      SELECT runtime_source, event_id, source_version, sdk_type, category, level, status, title
      FROM run_activity_events
      WHERE run_id = ?
      ORDER BY seq ASC
    `).all('run-active');
    expect(activeEvents).toEqual([
      {
        runtime_source: 'engine',
        event_id: workingId,
        source_version: workingId,
        sdk_type: 'engine.state_changed',
        category: 'lifecycle',
        level: 3,
        status: 'info',
        title: 'Working',
      },
    ]);

    expect(db.prepare('SELECT id, run_id, kind, label FROM run_activity ORDER BY id').all()).toEqual([
      { id: 100, run_id: 'run-term', kind: 'state', label: 'Planning' },
      { id: 101, run_id: 'run-term', kind: 'state', label: 'Completed' },
      { id: 102, run_id: 'run-active', kind: 'state', label: 'Working' },
    ]);

    expect(db.prepare('SELECT id, activity_finalized_at FROM runs ORDER BY id').all()).toEqual([
      { id: 'run-active', activity_finalized_at: null },
      { id: 'run-term', activity_finalized_at: 5000 },
    ]);

    expect(() => db.exec(`
      INSERT INTO run_activity_events (run_id,runtime_source,event_id,sdk_type,category,level,status,title,payload_json,occurred_at)
      VALUES ('run-active','engine','e-bad-lvl','engine.note','lifecycle',6,'info','Bad','{}',1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO run_activity_events (run_id,runtime_source,event_id,sdk_type,category,level,status,title,payload_json,occurred_at)
      VALUES ('run-active','engine','e-bad-cat','engine.note','bogus',3,'info','Bad','{}',1)
    `)).toThrow('CHECK');
    expect(() => db.exec(`
      INSERT INTO run_activity_events (run_id,runtime_source,event_id,sdk_type,category,level,status,title,payload_json,occurred_at)
      VALUES ('run-active','engine','e-bad-json','engine.note','lifecycle',3,'info','Bad','not-json',1)
    `)).toThrow('CHECK');
  } finally {
    db.close();
  }
});
