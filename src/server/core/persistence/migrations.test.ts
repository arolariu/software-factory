import { mkdtempDisposableSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { expect, it } from 'vitest';
import { lifecycleActivitySourceVersion } from '../security/activity-redact.js';
import { hasCurrentSchema, migrate, schemaVersion } from './migrations.js';
import { openDatabase } from './open.js';

const SQL_RUN_STATES = [
  'planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
  'resolving_conflicts', 'ready_for_review', 'completed', 'needs_attention',
  'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped', 'failed',
] as const;
const SQL_TERMINAL_RUN_STATES = ['completed', 'rejected', 'stopped', 'failed'] as const;

function migrated() {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function rollbackMigration35(db: SQLite.Database) {
  db.exec(`
    DROP TABLE run_takeover_intents;
    DROP INDEX one_active_run_per_issue;
    DROP INDEX runs_due;
    ALTER TABLE runs DROP COLUMN sync_mode;
    ALTER TABLE runs DROP COLUMN owner_device_id;
    ALTER TABLE runs DROP COLUMN owner_device_name;
    ALTER TABLE runs DROP COLUMN ownership_epoch;
    ALTER TABLE runs DROP COLUMN snapshot_version;
    ALTER TABLE runs DROP COLUMN synced_snapshot_version;
    ALTER TABLE runs DROP COLUMN legacy_free_text_redacted;
    ALTER TABLE runs DROP COLUMN remote_blob_sha;
    CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
      WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
    CREATE INDEX runs_due ON runs(next_poll_at)
      WHERE state NOT IN ('completed', 'rejected', 'stopped', 'failed');
    CREATE TABLE run_requests_prev (
      requester_id TEXT NOT NULL REFERENCES users(id),
      request_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('start', 'plan_decision', 'action', 'stop')),
      fingerprint TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (requester_id, request_id)
    ) STRICT;
    INSERT INTO run_requests_prev SELECT * FROM run_requests;
    DROP TABLE run_requests;
    ALTER TABLE run_requests_prev RENAME TO run_requests;
  `);
}

function rollbackMigrations33To35(db: SQLite.Database) {
  rollbackMigration35(db);
  db.exec('DROP TABLE artifact_metadata_outbox; DROP TABLE synced_artifact_blobs; DROP TABLE work_item_metadata; ALTER TABLE artifact_branches DROP COLUMN last_hydrated_commit_sha');
  db.exec('DROP TABLE factory_instance');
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

function rollbackBrainstorms(db: SQLite.Database) {
  db.exec(`DROP TABLE IF EXISTS issue_brainstorm_steps; DROP TABLE IF EXISTS issue_brainstorm_rounds;
    DROP TABLE issue_brainstorm_publications; DROP TABLE issue_brainstorm_requests;
    DROP TABLE issue_brainstorm_votes; DROP TABLE issue_brainstorm_versions;
    DROP TABLE issue_brainstorm_posts; DROP TABLE issue_brainstorms;`);
}

function rollbackMigrations43To45(db: SQLite.Database) {
  rollbackBrainstorms(db);
  db.exec('DROP TABLE run_local_history');
  db.exec('DROP TABLE local_git_operations; DROP TABLE local_git_bindings; DROP TABLE local_git_selections;');
  const fkEnabled = db.pragma('foreign_keys', { simple: true }) === 1;
  if (fkEnabled) db.pragma('foreign_keys = OFF');
  try {
    db.exec(`
      DROP TABLE identity_linked_flows;
      DROP TABLE repo_connector_bindings;
      DROP TABLE connector_profiles;
      DROP TABLE identity_grant_bindings;
      DROP TABLE byoc_tool_audit;
      DROP TABLE byoc_questions;
      DROP TABLE byoc_leases;
      ALTER TABLE runners DROP COLUMN copilot_token_lent;
      ALTER TABLE runners DROP COLUMN engine_available;
      DROP TABLE run_loadout_blobs;
      DROP TABLE run_loadout_items;
      DROP TABLE run_loadouts;
      DROP TABLE default_loadout_plugins;

      CREATE TABLE run_defaults_prev (
        user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
        work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed')),
        planner_model TEXT CHECK (planner_model IS NULL OR length(planner_model) BETWEEN 1 AND 128),
        implementer_model TEXT CHECK (implementer_model IS NULL OR length(implementer_model) BETWEEN 1 AND 128),
        reviewer_model TEXT CHECK (reviewer_model IS NULL OR length(reviewer_model) BETWEEN 1 AND 128),
        updated_at INTEGER NOT NULL,
        merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128)
      ) STRICT;
      INSERT INTO run_defaults_prev (user_id, work_mode, planner_model, implementer_model, reviewer_model, updated_at, merger_model)
      SELECT user_id, work_mode, planner_model, implementer_model, reviewer_model, updated_at, merger_model FROM run_defaults;
      DROP TABLE run_defaults;
      ALTER TABLE run_defaults_prev RENAME TO run_defaults;

      CREATE TABLE runs_prev (
        id TEXT NOT NULL PRIMARY KEY,
        requester_id TEXT NOT NULL REFERENCES users(id),
        connection_id TEXT NOT NULL REFERENCES repo_connections(id),
        repo_id TEXT NOT NULL REFERENCES repositories(id),
        identity_id TEXT NOT NULL REFERENCES identities(id),
        connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
        copilot_account_id TEXT NOT NULL,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        provider_repo_id TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        requester_login TEXT NOT NULL,
        requester_github_id TEXT NOT NULL,
        work_item_key TEXT NOT NULL,
        parent_issue_number INTEGER NOT NULL CHECK (parent_issue_number > 0),
        title TEXT NOT NULL CHECK (length(title) <= 1024),
        issue_url TEXT NOT NULL,
        work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
        planner_model TEXT NOT NULL CHECK (length(planner_model) BETWEEN 1 AND 128),
        planner_effort TEXT CHECK (planner_effort IS NULL OR length(planner_effort) BETWEEN 1 AND 32),
        implementer_model TEXT NOT NULL CHECK (length(implementer_model) BETWEEN 1 AND 128),
        implementer_effort TEXT CHECK (implementer_effort IS NULL OR length(implementer_effort) BETWEEN 1 AND 32),
        reviewer_model TEXT NOT NULL CHECK (length(reviewer_model) BETWEEN 1 AND 128),
        reviewer_effort TEXT CHECK (reviewer_effort IS NULL OR length(reviewer_effort) BETWEEN 1 AND 32),
        reviewer_same_family INTEGER NOT NULL CHECK (reviewer_same_family IN (0, 1)),
        conflict_max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (conflict_max_attempts > 0),
        conflict_stage_ms INTEGER NOT NULL DEFAULT 1800000 CHECK (conflict_stage_ms > 0),
        state TEXT NOT NULL CHECK (state IN ('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
          'resolving_conflicts', 'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping',
          'rejected', 'stopped', 'failed')),
        resume_state TEXT CHECK (resume_state IS NULL OR resume_state IN ('planning', 'awaiting_approval', 'filing',
          'working', 'waiting_for_merge', 'resolving_conflicts', 'ready_for_review', 'stopping')),
        attention_code TEXT CHECK (attention_code IS NULL OR length(attention_code) BETWEEN 1 AND 80),
        attention_note TEXT CHECK (attention_note IS NULL OR length(attention_note) <= 4000),
        pending_feedback TEXT CHECK (pending_feedback IS NULL OR length(pending_feedback) BETWEEN 1 AND 4000),
        plan_correction_used INTEGER NOT NULL DEFAULT 0 CHECK (plan_correction_used IN (0, 1)),
        pull_number INTEGER CHECK (pull_number IS NULL OR pull_number > 0),
        pull_url TEXT,
        pull_head_sha TEXT,
        next_poll_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        pull_draft INTEGER CHECK (pull_draft IS NULL OR pull_draft IN (0, 1)),
        custom_instructions TEXT CHECK (custom_instructions IS NULL OR
          (instr(custom_instructions, char(0)) = 0 AND length(custom_instructions) BETWEEN 1 AND 4000)),
        merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128),
        sync_mode TEXT NOT NULL DEFAULT 'owned' CHECK (sync_mode IN ('owned', 'mirrored')),
        owner_device_id TEXT CHECK (owner_device_id IS NULL OR length(owner_device_id) BETWEEN 1 AND 128),
        owner_device_name TEXT CHECK (owner_device_name IS NULL OR length(owner_device_name) BETWEEN 1 AND 64),
        ownership_epoch INTEGER NOT NULL DEFAULT 1 CHECK (ownership_epoch >= 1),
        snapshot_version INTEGER NOT NULL DEFAULT 1 CHECK (snapshot_version >= 1),
        synced_snapshot_version INTEGER NOT NULL DEFAULT 0 CHECK (synced_snapshot_version >= 0),
        legacy_free_text_redacted INTEGER NOT NULL DEFAULT 0 CHECK (legacy_free_text_redacted IN (0, 1)),
        remote_blob_sha TEXT CHECK (remote_blob_sha IS NULL OR (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*')),
        merger_effort TEXT CHECK (merger_effort IS NULL OR length(merger_effort) BETWEEN 1 AND 32),
        activity_finalized_at INTEGER,
        CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL))
      ) STRICT;
      INSERT INTO runs_prev (
        id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
        repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
        work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort,
        implementer_model, implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family,
        conflict_max_attempts, conflict_stage_ms, state, resume_state, attention_code, attention_note,
        pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at,
        created_at, updated_at, pull_draft, custom_instructions, merger_model, sync_mode, owner_device_id,
        owner_device_name, ownership_epoch, snapshot_version, synced_snapshot_version,
        legacy_free_text_redacted, remote_blob_sha, merger_effort, activity_finalized_at
      )
      SELECT
        id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
        repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id,
        work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model, planner_effort,
        implementer_model, implementer_effort, reviewer_model, reviewer_effort, reviewer_same_family,
        conflict_max_attempts, conflict_stage_ms, state, resume_state, attention_code, attention_note,
        pending_feedback, plan_correction_used, pull_number, pull_url, pull_head_sha, next_poll_at,
        created_at, updated_at, pull_draft, custom_instructions, merger_model, sync_mode, owner_device_id,
        owner_device_name, ownership_epoch, snapshot_version, synced_snapshot_version,
        legacy_free_text_redacted, remote_blob_sha, merger_effort, activity_finalized_at
      FROM runs;
      DROP TABLE runs;
      ALTER TABLE runs_prev RENAME TO runs;
      CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
        WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed');
      CREATE INDEX runs_due ON runs(next_poll_at)
        WHERE sync_mode = 'owned' AND state NOT IN ('completed', 'rejected', 'stopped', 'failed');
      CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);
      CREATE INDEX runs_insights_scope ON runs(requester_id, connection_id, repo_id, id);
      CREATE INDEX runs_pending_activity_finalization ON runs(updated_at)
        WHERE activity_finalized_at IS NULL AND state IN ('completed', 'rejected', 'stopped', 'failed');

      CREATE TABLE run_sessions_prev (
        id TEXT NOT NULL PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        piece_id TEXT,
        role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
        work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
        model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
        reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(reasoning_effort) BETWEEN 1 AND 32),
        session_id TEXT,
        session_url TEXT,
        head_sha TEXT,
        pending_turn_id TEXT,
        provider_state TEXT CHECK (provider_state IS NULL OR provider_state IN ('queued', 'in_progress', 'completed',
          'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled')),
        observed_at INTEGER,
        read_marker INTEGER,
        turn_ended_at INTEGER,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('tasks_api', 'sdk')),
        ai_credits REAL CHECK (ai_credits IS NULL OR ai_credits >= 0),
        premium_requests REAL CHECK (premium_requests IS NULL OR premium_requests >= 0),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        model_source TEXT CHECK (model_source IS NULL OR model_source IN ('configured', 'provider')),
        FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id),
        CHECK ((role IN ('planner', 'resolver')) = (piece_id IS NULL)),
        CHECK ((usage_source IS NULL) = (ai_credits IS NULL AND premium_requests IS NULL))
      ) STRICT;
      INSERT INTO run_sessions_prev SELECT * FROM run_sessions;
      DROP TABLE run_sessions;
      ALTER TABLE run_sessions_prev RENAME TO run_sessions;
      CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
        WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';
      CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
      CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
      CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;
      CREATE UNIQUE INDEX one_active_resolver ON run_sessions(run_id) WHERE role = 'resolver' AND active = 1;
      CREATE UNIQUE INDEX run_session_run_identity ON run_sessions(run_id, id);
      CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id);
      CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at));
      CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at);
    `);
  } finally {
    if (fkEnabled) db.pragma('foreign_keys = ON');
  }
}

function rollbackMigrations33To36(db: SQLite.Database) {
  rollbackMigrations43To45(db);
  db.exec(dropLocalRunsTables);
  rollbackMigrations33To35(db);
}

const dropLocalTurnAgentColumns = 'ALTER TABLE run_local_turns DROP COLUMN agent_scripts_json; ALTER TABLE run_local_turns DROP COLUMN agent_skills_json; ALTER TABLE run_local_turns DROP COLUMN agent_name; ALTER TABLE run_local_turns DROP COLUMN agent_package;';
const dropUnifiedActivityTables = `${dropLocalTurnAgentColumns} DROP INDEX runs_pending_activity_finalization; DROP TABLE run_activity_events; ALTER TABLE runs DROP COLUMN activity_finalized_at;`;
const dropPluginsTables = `${dropUnifiedActivityTables} DROP INDEX mcp_servers_by_owner_plugin; ALTER TABLE mcp_servers DROP COLUMN owner_plugin_id; DROP TABLE plugin_files; DROP TABLE plugin_versions; DROP TABLE plugins;`;
const dropLocalRunsTables = `${dropPluginsTables} DROP TABLE agent_versions; DROP TABLE agents; ALTER TABLE management_settings DROP COLUMN factory_managed_max_concurrent; DROP TABLE run_local_session_events; ALTER TABLE runs DROP COLUMN merger_effort; DROP TABLE run_local_turns; DROP TABLE run_workspaces;`;
const dropJobsTables = `DROP TABLE job_pending_completions; DROP TABLE job_github_launch_effects; DROP TABLE job_draft_publish_effects; DROP TABLE job_runs; DROP TABLE job_versions; DROP TABLE job_records; DROP job_branch_sync_noop;`.replace(' DROP job_branch_sync_noop;', ' DROP TABLE job_branch_sync; DROP TABLE job_instance_meta;');
const dropByocTables = 'DROP TABLE runner_copilot_grants; DROP TABLE runner_artifact_snapshots; DROP TABLE runner_artifact_publications; DROP TABLE runner_copilot_flows; DROP TABLE runner_pairings; DROP TABLE runners; DROP TABLE byoc_settings';

const readSql = (name: string) => readFileSync(new URL(`./migrations/${name}.sql`, import.meta.url), 'utf8');

it('restores a v52 backup without turning saved proposals or draft votes into idea verdicts', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'factory-brainstorm-upgrade-'));
  const file = join(directory.path, 'factory.sqlite');
  let db = migrated();
  try {
    rollbackBrainstorms(db);
    db.exec(readSql('20261218200000-issues-brainstorms'));
    db.exec(readSql('20261218223046-issues-brainstorm-rosters'));
    db.pragma('user_version = 52');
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
    expect(db.prepare('SELECT count(*) FROM issue_brainstorm_rounds').pluck().get()).toBe(0);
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
  const db = migrated();
  try {
    rollbackBrainstorms(db);
    db.exec(readSql('20261218200000-issues-brainstorms'));
    db.pragma('user_version = 51');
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
  const db = migrated();
  try {
    rollbackBrainstorms(db);
    if (version < 50) db.exec('DROP TABLE run_local_history');
    if (version < 49) db.exec('DROP TABLE identity_linked_flows');
    if (version < 48) {
      db.exec('DROP TABLE repo_connector_bindings; DROP TABLE connector_profiles; DROP TABLE identity_grant_bindings;');
    }
    if (version === 45) {
      db.exec('DROP TABLE local_git_operations; DROP TABLE local_git_bindings; DROP TABLE local_git_selections;');
    }
    db.exec(`
      INSERT INTO users VALUES ('owner');
      INSERT INTO identities(id,user_id,provider,issuer,subject)
        VALUES ('actor','owner','github','tenant.ghe.com','42');
      INSERT INTO repositories(id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('repo','github','tenant.ghe.com','team','101','https://tenant.ghe.com/team/repository');
      INSERT INTO repo_connections(id,repo_id,user_id,identity_id,connected_at)
        VALUES ('connection','repo','owner','actor',1);
    `);
    db.pragma(`user_version = ${version}`);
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
    migrate(db, [{ version: 1, sql: readSql('001-foundation') }]);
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
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.exec(dropByocTables);
    db.exec('DROP TABLE attachment_batches; DROP TABLE artifact_effects; DROP TABLE artifact_branches; ALTER TABLE repository_sync DROP COLUMN provision_artifact_branch');
    db.exec('ALTER TABLE identities DROP COLUMN login');
    db.exec('DROP INDEX runs_insights_scope; DROP INDEX run_sessions_insights_scope; DROP INDEX run_sessions_insights_order');
    db.exec('DROP INDEX run_sessions_insights_window; DROP INDEX run_cost_checkpoints_by_session');
    db.exec('DROP TABLE run_conflict_attempts');
    db.exec('DROP TABLE run_cost_checkpoints; DROP INDEX run_session_run_identity');
    db.exec('ALTER TABLE run_sessions DROP COLUMN model_source');
    db.exec('ALTER TABLE management_settings DROP COLUMN visual_evidence_enabled');
    db.exec('DROP TABLE repository_issue_updates');
    db.pragma('user_version = 20');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    const column = db.prepare("SELECT name FROM pragma_table_info('run_sessions') WHERE name = 'model_source'").get();
    expect(column).toEqual({ name: 'model_source' });
    const visualColumn = db.prepare("SELECT name FROM pragma_table_info('management_settings') WHERE name = 'visual_evidence_enabled'").get();
    expect(visualColumn).toEqual({ name: 'visual_evidence_enabled' });
  } finally { db.close(); }
});

it('upgrades the prior runs schema with the Insights window index', () => {
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.exec(dropByocTables);
    db.exec('DROP TABLE attachment_batches; DROP TABLE artifact_effects; DROP TABLE artifact_branches; ALTER TABLE repository_sync DROP COLUMN provision_artifact_branch');
    db.exec('ALTER TABLE identities DROP COLUMN login');
    db.exec('DROP INDEX runs_insights_scope; DROP INDEX run_sessions_insights_scope; DROP INDEX run_sessions_insights_order');
    db.exec('DROP INDEX run_sessions_insights_window; DROP INDEX run_cost_checkpoints_by_session');
    db.pragma('user_version = 25');
    migrate(db);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='run_sessions_insights_window'").get())
      .toEqual({ sql: 'CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id)' });
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='run_cost_checkpoints_by_session'").get())
      .toEqual({ sql: 'CREATE INDEX run_cost_checkpoints_by_session ON run_cost_checkpoints(run_id, run_session_id)' });
  } finally { db.close(); }
});

it('upgrades the Insights indexes for scoped streaming reads', () => {
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.exec(dropByocTables);
    db.exec('DROP TABLE attachment_batches; DROP TABLE artifact_effects; DROP TABLE artifact_branches; ALTER TABLE repository_sync DROP COLUMN provision_artifact_branch');
    db.exec('ALTER TABLE identities DROP COLUMN login');
    db.exec('DROP INDEX runs_insights_scope; DROP INDEX run_sessions_insights_scope; DROP INDEX run_sessions_insights_order');
    db.pragma('user_version = 26');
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
  const db = migrated();
  try {
    db.exec("INSERT INTO users VALUES ('u1')");
    db.exec("INSERT INTO identities (id,user_id,provider,issuer,subject,display_name) VALUES ('i1','u1','github','portal:github.com','42','Alex Olariu')");
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.exec(dropByocTables);
    db.exec('DROP TABLE attachment_batches; DROP TABLE artifact_effects; DROP TABLE artifact_branches; ALTER TABLE repository_sync DROP COLUMN provision_artifact_branch');
    db.exec('ALTER TABLE identities DROP COLUMN login');
    db.pragma('user_version = 27');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM pragma_table_info('identities') WHERE name = 'login'").get())
      .toEqual({ name: 'login' });
    expect(db.prepare("SELECT display_name, login FROM identities WHERE id = 'i1'").get())
      .toEqual({ display_name: 'Alex Olariu', login: null });
  } finally { db.close(); }
});

it('migration 29 creates artifact_branches, artifact_effects, and the unsettled index', () => {
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.exec(dropByocTables);
    db.exec('DROP TABLE attachment_batches; DROP TABLE artifact_effects; DROP TABLE artifact_branches; ALTER TABLE repository_sync DROP COLUMN provision_artifact_branch');
    db.pragma('user_version = 28');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'artifact_effects_unsettled'").get())
      .toEqual({ name: 'artifact_effects_unsettled' });
  } finally { db.close(); }
});

it('migrations 30 and 31 upgrade v29 with all BYOC and runner grant tables and partial unique indexes', () => {
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.exec(dropByocTables);
    db.pragma('user_version = 29');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare<[], { name: string }>(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
        'byoc_settings', 'runners', 'runner_pairings', 'runner_copilot_flows',
        'runner_artifact_publications', 'runner_artifact_snapshots', 'runner_copilot_grants'
      ) ORDER BY name`,
    ).all().map(({ name }) => name)).toEqual([
      'byoc_settings',
      'runner_artifact_publications',
      'runner_artifact_snapshots',
      'runner_copilot_flows',
      'runner_copilot_grants',
      'runner_pairings',
      'runners',
    ]);
    expect(db.prepare<[string], { name: string }>(
      'SELECT name FROM pragma_table_info(?) ORDER BY cid',
    ).all('runner_artifact_publications').map(({ name }) => name)).toEqual([
      'runner_id',
      'connection_id',
      'published_revision',
      'updated_at',
    ]);
    expect(db.prepare<[string], { name: string }>(
      'SELECT name FROM pragma_table_info(?) ORDER BY cid',
    ).all('runner_artifact_snapshots').map(({ name }) => name)).toEqual([
      'runner_id',
      'revision',
      'payload_json',
      'created_at',
    ]);
    expect(db.prepare<[], { name: string }>(
      `SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
        'one_default_runner_per_user', 'one_active_copilot_flow_per_runner'
      ) ORDER BY name`,
    ).all().map(({ name }) => name)).toEqual([
      'one_active_copilot_flow_per_runner',
      'one_default_runner_per_user',
    ]);
  } finally { db.close(); }
});

it('migration 32 creates job cache, instance meta, and effect ledger tables', () => {
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.exec(dropJobsTables);
    db.pragma('user_version = 31');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  const db = migrated();
  try {
    rollbackMigrations33To36(db);
    db.pragma('user_version = 32');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  const db = migrated();
  try {
    const artifactEffectsSqlBefore = db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_effects'",
    ).get();
    rollbackMigrations43To45(db);
    db.exec(dropLocalRunsTables);
    rollbackMigration35(db);
    db.exec('DROP TABLE artifact_metadata_outbox; DROP TABLE synced_artifact_blobs; DROP TABLE work_item_metadata; ALTER TABLE artifact_branches DROP COLUMN last_hydrated_commit_sha');
    db.pragma('user_version = 33');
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

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'artifact_metadata_outbox_due'").get())
      .toEqual({ name: 'artifact_metadata_outbox_due' });
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'artifact_effects'").get())
      .toEqual(artifactEffectsSqlBefore);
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
  const db = migrated();
  try {
    rollbackMigrations43To45(db);
    db.exec(dropLocalRunsTables);
    rollbackMigration35(db);
    db.pragma('user_version = 34');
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  expect(schemaVersion).toBe(53);
  const db = migrated();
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
    rollbackMigrations43To45(db);
    db.exec(dropLocalRunsTables);
    db.pragma('user_version = 35');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  expect(schemaVersion).toBe(53);
  const db = migrated();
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
    rollbackMigrations43To45(db);
    db.exec(`
      ${dropPluginsTables}
      DROP TABLE agent_versions;
      DROP TABLE agents;
      ALTER TABLE management_settings DROP COLUMN factory_managed_max_concurrent;
      DROP TABLE run_local_session_events;
      ALTER TABLE run_local_turns DROP COLUMN status_history_json;
      ALTER TABLE run_local_turns DROP COLUMN last_output_excerpt;
      ALTER TABLE run_local_turns DROP COLUMN prompt_summary;
      ALTER TABLE run_local_turns DROP COLUMN failed_tool_count;
      ALTER TABLE run_local_turns DROP COLUMN tool_call_count;
      ALTER TABLE run_local_turns DROP COLUMN retry_count;
      ALTER TABLE run_local_turns DROP COLUMN exit_signal;
      ALTER TABLE run_local_turns DROP COLUMN exit_code;
      ALTER TABLE run_local_turns DROP COLUMN error_detail;
      ALTER TABLE run_local_turns DROP COLUMN failure_category;
    `);
    db.pragma('user_version = 36');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);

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
    migrate(db, [{ version: 1, sql: readSql('001-foundation') }]);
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
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  const db = migrated();
  try {
    db.exec("INSERT INTO mcp_servers (id,name,origin,archived_at,created_at) VALUES ('m-standalone','standalone','owner',NULL,1)");
    rollbackMigrations43To45(db);
    db.exec(dropPluginsTables);
    db.pragma('user_version = 39');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  expect(schemaVersion).toBe(53);
  const db = migrated();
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
    rollbackMigrations43To45(db);
    db.exec(dropLocalTurnAgentColumns);
    db.pragma('user_version = 41');
    expect(hasCurrentSchema(db)).toBe(false);

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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

it('migration 11 adds team runs', () => {
  const db = new SQLite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options',
      '011-team-runs', '012-capability-stores', '013-run-merge-effect', '014-piece-retry-guidance-and-skip',
      '20261204204000-runs-conflict-stage', '20261205183600-runs-pull-draft', '20261205210000-runs-conflict-check-evidence',
      '20261205220000-runs-copilot-api-review', '20261204184200-runs-custom-instructions'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
    db.exec('INSERT INTO management_settings VALUES (1,4,0)');
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options',
      '011-team-runs', '012-capability-stores'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options',
      '011-team-runs', '012-capability-stores', '013-run-merge-effect'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options',
      '011-team-runs', '012-capability-stores', '013-run-merge-effect', '014-piece-retry-guidance-and-skip'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options',
      '011-team-runs', '012-capability-stores', '013-run-merge-effect', '014-piece-retry-guidance-and-skip'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    const files = ['001-foundation', '002-identity', '003-repository-sync', '004-management', '005-management-authorization',
      '006-task-observations', '007-supervised-starts', '008-task-controls', '009-task-sdk-usage', '010-task-start-options',
      '011-team-runs', '012-capability-stores', '013-run-merge-effect', '014-piece-retry-guidance-and-skip'];
    migrate(db, files.map((name, index) => ({ version: index + 1, sql: readSql(name) })));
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
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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
  const db = migrated();
  try {
    rollbackMigrations43To45(db);
    db.exec(dropUnifiedActivityTables);
    db.pragma('user_version = 40');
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

    expect(schemaVersion).toBe(53);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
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

it('migrations 43-45 add BYOC work mode, run loadouts, and BYOC lease/question/audit tables with strict checks and FKs', () => {
  expect(schemaVersion).toBe(53);
  const db = migrated();
  try {
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);

    db.exec(`
      INSERT INTO users VALUES ('u1');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('i1','u1','github','github.com','42');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('r1','github','github.com','1','2','https://github.com/org/repo');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('c1','r1','u1','i1',1);
      INSERT INTO runners (id,user_id,public_key,name,platform,arch,version,protocol_version,state,created_at,updated_at)
        VALUES ('11111111-2222-4333-8444-555555555555','u1','pk-1','box-1','linux','x64','0.1.0',1,'paired',1,1);
      INSERT INTO run_defaults (user_id,work_mode,planner_model,implementer_model,reviewer_model,merger_model,updated_at)
        VALUES ('u1','factory_managed','gpt-5','gpt-5','claude-sonnet-4','gpt-5',1);
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at,activity_finalized_at)
        VALUES ('run-existing','u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42','7',7,'Existing',
        'https://github.com/org/repo/issues/7','factory_managed','gpt-5','gpt-5','claude-sonnet-4',0,'completed',1,1,500,500);
      INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
        VALUES ('sess-existing','run-existing',NULL,'planner','factory_managed','gpt-5',1,1,1);
    `);

    rollbackMigrations43To45(db);
    db.pragma('user_version = 42');
    expect(hasCurrentSchema(db)).toBe(false);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    expect(hasCurrentSchema(db)).toBe(true);

    expect(db.prepare("SELECT work_mode, runner_id, activity_finalized_at FROM runs WHERE id='run-existing'").get())
      .toEqual({ work_mode: 'factory_managed', runner_id: null, activity_finalized_at: 500 });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'runs_pending_activity_finalization'").get())
      .toEqual({ name: 'runs_pending_activity_finalization' });
    expect(db.prepare("SELECT work_mode FROM run_sessions WHERE id='sess-existing'").get())
      .toEqual({ work_mode: 'factory_managed' });
    expect(db.prepare("SELECT engine_available, copilot_token_lent FROM runners WHERE id='11111111-2222-4333-8444-555555555555'").get())
      .toEqual({ engine_available: 0, copilot_token_lent: 0 });
    expect(() => db.exec("UPDATE runners SET engine_available = 2 WHERE id='11111111-2222-4333-8444-555555555555'")).toThrow('CHECK');
    expect(() => db.exec("UPDATE runners SET copilot_token_lent = -1 WHERE id='11111111-2222-4333-8444-555555555555'")).toThrow('CHECK');

    db.exec("UPDATE run_defaults SET work_mode = 'byoc' WHERE user_id = 'u1'");
    expect(db.prepare("SELECT work_mode FROM run_defaults WHERE user_id = 'u1'").get()).toEqual({ work_mode: 'byoc' });

    const insertByocRun = (id: string, workItemKey: string, runnerId: string | null) => db.prepare(`
      INSERT INTO runs (id,requester_id,connection_id,repo_id,identity_id,connection_generation,copilot_account_id,
        repo_owner,repo_name,provider_repo_id,default_branch,requester_login,requester_github_id,work_item_key,
        parent_issue_number,title,issue_url,work_mode,runner_id,planner_model,implementer_model,reviewer_model,reviewer_same_family,
        state,next_poll_at,created_at,updated_at)
      VALUES (?,'u1','c1','r1','i1',1,'cop-1','org','repo','2','main','octocat','42',?,8,'BYOC run',
        'https://github.com/org/repo/issues/8','byoc',?,'gpt-5','gpt-5','claude-sonnet-4',0,'planning',1,1,1)
    `).run(id, workItemKey, runnerId);

    expect(() => insertByocRun('run-byoc-null', '8', null)).toThrow('CHECK');
    expect(() => insertByocRun('run-byoc-badfk', '8', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')).toThrow('FOREIGN KEY');
    insertByocRun('run-byoc-1', '8', '11111111-2222-4333-8444-555555555555');
    expect(db.prepare("SELECT work_mode, runner_id FROM runs WHERE id='run-byoc-1'").get()).toEqual({
      work_mode: 'byoc',
      runner_id: '11111111-2222-4333-8444-555555555555',
    });
    db.exec(`INSERT INTO run_sessions (id,run_id,piece_id,role,work_mode,model,active,created_at,updated_at)
      VALUES ('sess-byoc-1','run-byoc-1',NULL,'planner','byoc','gpt-5',1,1,1)`);

    db.exec("INSERT INTO plugins VALUES ('plug-1','acme-kit','Kit','authored',NULL,1)");
    db.exec("INSERT INTO default_loadout_plugins (user_id,role,plugin_id) VALUES ('u1','planner','plug-1')");
    expect(() => db.exec("INSERT INTO default_loadout_plugins (user_id,role,plugin_id) VALUES ('u1','owner','plug-1')")).toThrow('CHECK');
    expect(() => db.exec("INSERT INTO default_loadout_plugins (user_id,role,plugin_id) VALUES ('u1','planner','missing-plug')")).toThrow('FOREIGN KEY');

    const digest = 'a'.repeat(64);
    db.prepare('INSERT INTO run_loadouts (run_id,role,digest,created_at) VALUES (?,?,?,?)')
      .run('run-byoc-1', 'planner', digest, 100);
    expect(() => db.prepare('INSERT INTO run_loadouts (run_id,role,digest,created_at) VALUES (?,?,?,?)')
      .run('missing-run', 'planner', digest, 100)).toThrow('FOREIGN KEY');
    expect(() => db.prepare('INSERT INTO run_loadouts (run_id,role,digest,created_at) VALUES (?,?,?,?)')
      .run('run-byoc-1', 'implementer', digest, 'not-an-int')).toThrow(/cannot store .* value in INTEGER column/i);

    db.prepare(`INSERT INTO run_loadout_items
      (run_id,role,item_kind,delivered_name,source_id,source_version,server_tool_name,schema_hash,definition_json)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run('run-byoc-1', 'planner', 'mcp_tool', 'sentry__get_issue', 'srv-1', 1, 'get_issue', 'b'.repeat(64), '{"name":"get_issue"}');
    expect(() => db.prepare(`INSERT INTO run_loadout_items
      (run_id,role,item_kind,delivered_name,source_id,source_version,server_tool_name,schema_hash,definition_json)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run('run-byoc-1', 'reviewer', 'mcp_tool', 'sentry__get_issue', 'srv-1', 1, 'get_issue', 'b'.repeat(64), '{}')).toThrow('FOREIGN KEY');

    db.prepare('INSERT INTO run_loadout_blobs (sha256,size_bytes,content,created_at) VALUES (?,?,?,?)')
      .run('c'.repeat(64), 4, Buffer.from('test'), 100);
    expect(() => db.prepare('INSERT INTO run_loadout_blobs (sha256,size_bytes,content,created_at) VALUES (?,?,?,?)')
      .run('d'.repeat(64), 4, 'not-a-blob', 100)).toThrow(/cannot store .* value in BLOB column/i);

    db.prepare(`INSERT INTO byoc_leases
      (id,run_id,session_row_id,runner_id,epoch,role,pass_kind,state,offer_payload_json,last_acked_seq,
       result_sha,error_code,error_category,error_note,consecutive_declines,offered_at,accepted_at,
       lapsed_at,lapse_deadline_at,ended_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        'lease-1', 'run-byoc-1', 'sess-byoc-1', '11111111-2222-4333-8444-555555555555',
        1, 'planner', 'planner_initial', 'active', '{"branchName":"factory/issue-8"}', 0,
        null, null, null, null, 0, 10, 11, null, null, null, 10, 11,
      );
    expect(() => db.prepare(`INSERT INTO byoc_leases
      (id,run_id,session_row_id,runner_id,epoch,role,pass_kind,state,offer_payload_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run('lease-bad', 'run-byoc-1', 'sess-byoc-1', '11111111-2222-4333-8444-555555555555', 1, 'planner', 'planner_initial', 'bogus', '{}', 10, 10))
      .toThrow('CHECK');
    expect(() => db.prepare(`INSERT INTO byoc_leases
      (id,run_id,session_row_id,runner_id,epoch,role,pass_kind,state,offer_payload_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run('lease-fk', 'run-byoc-1', 'missing-sess', '11111111-2222-4333-8444-555555555555', 1, 'planner', 'planner_initial', 'queued', '{}', 10, 10))
      .toThrow('FOREIGN KEY');

    db.prepare(`INSERT INTO byoc_questions
      (id,run_id,lease_id,session_row_id,question,choices_json,state,answer,delivered,created_at,answered_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run('q-1', 'run-byoc-1', 'lease-1', 'sess-byoc-1', 'Blue or green?', '["blue","green"]', 'open', null, 0, 12, null);
    expect(() => db.prepare(`INSERT INTO byoc_questions
      (id,run_id,lease_id,session_row_id,question,choices_json,state,answer,delivered,created_at,answered_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run('q-bad', 'run-byoc-1', 'lease-1', 'sess-byoc-1', 'Q?', null, 'answered', null, 0, 12, null))
      .toThrow('CHECK');

    db.prepare(`INSERT INTO byoc_tool_audit
      (id,run_id,session_row_id,role,server_id,tool_name,outcome,error_code,duration_ms,request_bytes,response_bytes,occurred_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('aud-1', 'run-byoc-1', 'sess-byoc-1', 'planner', 'srv-1', 'sentry__get_issue', 'ok', null, 45, 120, 480, 13);
    expect(() => db.prepare(`INSERT INTO byoc_tool_audit
      (id,run_id,session_row_id,role,server_id,tool_name,outcome,error_code,duration_ms,request_bytes,response_bytes,occurred_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('aud-bad', 'run-byoc-1', 'sess-byoc-1', 'planner', 'srv-1', 'sentry__get_issue', 'ok', null, 'fast', 120, 480, 13))
      .toThrow(/cannot store .* value in INTEGER column/i);

    expect(db.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type = 'index' AND name IN (
        'byoc_leases_active_by_runner', 'byoc_leases_by_run',
        'byoc_questions_open_by_run', 'byoc_tool_audit_by_run'
      )
      ORDER BY name
    `).all()).toEqual([
      { name: 'byoc_leases_active_by_runner' },
      { name: 'byoc_leases_by_run' },
      { name: 'byoc_questions_open_by_run' },
      { name: 'byoc_tool_audit_by_run' },
    ]);
  } finally {
    db.close();
  }
});
