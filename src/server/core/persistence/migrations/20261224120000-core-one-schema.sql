-- Version 57: strict types in every table, an explicit order where the order of insertion matters, and no dead objects.
-- The result must match the files in ../schema/. Foreign keys are off while migrations run, and checked afterwards.

DROP TABLE repo_snapshots;

-- No statement uses these, or another index already covers them.
DROP INDEX connector_profiles_by_owner;
DROP INDEX issue_brainstorm_publications_unsettled;
DROP INDEX issue_brainstorms_library;
DROP INDEX repo_connector_bindings_by_profile;
DROP INDEX repository_issue_updates_unsettled;
DROP INDEX run_activity_events_prune;
DROP INDEX run_conflict_attempts_by_run;
DROP INDEX run_cost_checkpoints_by_run;

CREATE TABLE new_agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  source_agent TEXT CHECK (source_agent IS NULL OR length(source_agent) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL
) STRICT;
INSERT INTO new_agents (id, name, origin, source_agent, created_at)
  SELECT id, name, origin, source_agent, created_at FROM agents ORDER BY rowid;
DROP TABLE agents;
ALTER TABLE new_agents RENAME TO agents;
CREATE UNIQUE INDEX agents_unique_name ON agents (lower(name));

CREATE TABLE new_agent_versions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  description TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('planning', 'implementation', 'review', 'merging', 'general')),
  model TEXT CHECK (model IS NULL OR length(model) BETWEEN 1 AND 128),
  skills_json TEXT NOT NULL CHECK (json_valid(skills_json)),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  agent_md TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  author TEXT NOT NULL CHECK (author IN ('release', 'owner')),
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  git_branch TEXT NOT NULL CHECK (length(git_branch) BETWEEN 1 AND 128),
  git_path TEXT NOT NULL CHECK (length(git_path) BETWEEN 1 AND 256),
  git_commit_sha TEXT CHECK (git_commit_sha IS NULL OR (length(git_commit_sha) = 40 AND git_commit_sha NOT GLOB '*[^0-9a-f]*')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, version)
) STRICT;
INSERT INTO new_agent_versions (
    agent_id, version, content_hash, description, phase, model, skills_json, tools_json, agent_md, hidden_characters,
    author, source_release, note, git_branch, git_path, git_commit_sha, created_at
  )
  SELECT
    agent_id, version, content_hash, description, phase, model, skills_json, tools_json, agent_md, hidden_characters,
    author, source_release, note, git_branch, git_path, git_commit_sha, created_at
  FROM agent_versions ORDER BY rowid;
DROP TABLE agent_versions;
ALTER TABLE new_agent_versions RENAME TO agent_versions;
CREATE TRIGGER agent_versions_immutable BEFORE UPDATE ON agent_versions
  BEGIN SELECT RAISE(ABORT, 'agent versions are immutable'); END;

CREATE TABLE new_users (
  id TEXT NOT NULL PRIMARY KEY
) STRICT;
INSERT INTO new_users (id)
  SELECT id FROM users ORDER BY rowid;
DROP TABLE users;
ALTER TABLE new_users RENAME TO users;

CREATE TABLE new_identities (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure_devops')),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  login TEXT,
  UNIQUE (provider, issuer, subject),
  UNIQUE (id, user_id)
) STRICT;
INSERT INTO new_identities (id, user_id, provider, issuer, subject, display_name, avatar_url, login)
  SELECT id, user_id, provider, issuer, subject, display_name, avatar_url, login FROM identities ORDER BY rowid;
DROP TABLE identities;
ALTER TABLE new_identities RENAME TO identities;

CREATE TABLE new_delegated_grants (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('portal', 'repository', 'copilot')),
  registration_binding TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  revoked_at INTEGER,
  superseded_by TEXT REFERENCES delegated_grants(id),
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id),
  UNIQUE (user_id, identity_id, host_id, purpose, registration_binding),
  UNIQUE (id, user_id, purpose),
  UNIQUE (id, user_id, identity_id, purpose)
) STRICT;
INSERT INTO new_delegated_grants (
    id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref, revoked_at, superseded_by
  )
  SELECT
    id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref, revoked_at, superseded_by
  FROM delegated_grants ORDER BY rowid;
DROP TABLE delegated_grants;
ALTER TABLE new_delegated_grants RENAME TO delegated_grants;

CREATE TABLE new_copilot_defaults (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  account_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'copilot' CHECK (purpose = 'copilot'),
  FOREIGN KEY (account_id, user_id, purpose) REFERENCES delegated_grants(id, user_id, purpose)
) STRICT;
INSERT INTO new_copilot_defaults (user_id, account_id, purpose)
  SELECT user_id, account_id, purpose FROM copilot_defaults ORDER BY rowid;
DROP TABLE copilot_defaults;
ALTER TABLE new_copilot_defaults RENAME TO copilot_defaults;

CREATE TABLE new_portal_sessions (
  session_hash TEXT PRIMARY KEY NOT NULL,
  csrf_token TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  identity_id TEXT,
  host_id TEXT,
  registration_binding TEXT,
  expires_at INTEGER NOT NULL,
  CHECK ((user_id IS NULL) = (identity_id IS NULL)),
  CHECK ((user_id IS NULL) = (host_id IS NULL)),
  CHECK ((user_id IS NULL) = (registration_binding IS NULL)),
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id)
) STRICT;
INSERT INTO new_portal_sessions (session_hash, csrf_token, user_id, identity_id, host_id, registration_binding, expires_at)
  SELECT session_hash, csrf_token, user_id, identity_id, host_id, registration_binding, expires_at FROM portal_sessions ORDER BY rowid;
DROP TABLE portal_sessions;
ALTER TABLE new_portal_sessions RENAME TO portal_sessions;
CREATE INDEX portal_sessions_expiry ON portal_sessions (expires_at);

CREATE TABLE new_oauth_intents (
  state_hash TEXT PRIMARY KEY NOT NULL,
  session_hash TEXT NOT NULL REFERENCES portal_sessions(session_hash) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure-devops')),
  host_id TEXT NOT NULL,
  registration_binding TEXT NOT NULL,
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
INSERT INTO new_oauth_intents (
    state_hash, session_hash, provider, host_id, registration_binding, intent_json, verifier, expires_at
  )
  SELECT
    state_hash, session_hash, provider, host_id, registration_binding, intent_json, verifier, expires_at
  FROM oauth_intents ORDER BY rowid;
DROP TABLE oauth_intents;
ALTER TABLE new_oauth_intents RENAME TO oauth_intents;
CREATE INDEX oauth_intents_by_session ON oauth_intents (session_hash);
CREATE INDEX oauth_intents_expiry ON oauth_intents (expires_at);

CREATE TABLE new_repositories (
  id TEXT NOT NULL PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure_devops', 'local_git')),
  canonical_host TEXT NOT NULL,
  provider_scope TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  UNIQUE (provider, canonical_host, provider_scope, provider_repo_id)
) STRICT;
INSERT INTO new_repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url, name)
  SELECT id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url, name FROM repositories ORDER BY rowid;
DROP TABLE repositories;
ALTER TABLE new_repositories RENAME TO repositories;

CREATE TABLE new_repo_connections (
  id TEXT NOT NULL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  identity_id TEXT NOT NULL,
  connected_at INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  removal_requested_at INTEGER,
  retired_at INTEGER CHECK (retired_at IS NULL OR removal_requested_at IS NULL),
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id),
  UNIQUE (id, repo_id, user_id, identity_id)
) STRICT;
INSERT INTO new_repo_connections (
    id, repo_id, user_id, identity_id, connected_at, generation, removal_requested_at, retired_at
  )
  SELECT id, repo_id, user_id, identity_id, connected_at, generation, removal_requested_at, retired_at FROM repo_connections ORDER BY rowid;
DROP TABLE repo_connections;
ALTER TABLE new_repo_connections RENAME TO repo_connections;
CREATE UNIQUE INDEX one_current_connection_per_user_repo ON repo_connections (user_id, repo_id) WHERE retired_at IS NULL;

CREATE TABLE new_connection_access (
  connection_id TEXT PRIMARY KEY NOT NULL,
  repo_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'repository' CHECK (purpose = 'repository'),
  generation INTEGER NOT NULL CHECK (generation > 0),
  access_verified_at INTEGER,
  denied_at INTEGER,
  FOREIGN KEY (connection_id, repo_id, user_id, identity_id) REFERENCES repo_connections(id, repo_id, user_id, identity_id),
  FOREIGN KEY (grant_id, user_id, identity_id, purpose) REFERENCES delegated_grants(id, user_id, identity_id, purpose)
) STRICT;
INSERT INTO new_connection_access (
    connection_id, repo_id, user_id, identity_id, grant_id, purpose, generation, access_verified_at, denied_at
  )
  SELECT
    connection_id, repo_id, user_id, identity_id, grant_id, purpose, generation, access_verified_at, denied_at
  FROM connection_access ORDER BY rowid;
DROP TABLE connection_access;
ALTER TABLE new_connection_access RENAME TO connection_access;

CREATE TABLE new_mcp_servers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin = 'owner'),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  owner_plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE
) STRICT;
INSERT INTO new_mcp_servers (id, name, origin, archived_at, created_at, owner_plugin_id)
  SELECT id, name, origin, archived_at, created_at, owner_plugin_id FROM mcp_servers ORDER BY rowid;
DROP TABLE mcp_servers;
ALTER TABLE new_mcp_servers RENAME TO mcp_servers;
CREATE INDEX mcp_servers_by_owner_plugin ON mcp_servers (owner_plugin_id) WHERE owner_plugin_id IS NOT NULL;
CREATE UNIQUE INDEX mcp_servers_unique_name ON mcp_servers (lower(name));

CREATE TABLE new_mcp_server_versions (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  transport TEXT NOT NULL CHECK (transport IN ('local', 'http', 'sse')),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 600000),
  target TEXT NOT NULL,
  declared_tools_json TEXT NOT NULL CHECK (json_valid(declared_tools_json)),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, version)
) STRICT;
INSERT INTO new_mcp_server_versions (
    server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json, author, source_release, note,
    created_at
  )
  SELECT
    server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json, author, source_release, note,
    created_at
  FROM mcp_server_versions ORDER BY rowid;
DROP TABLE mcp_server_versions;
ALTER TABLE new_mcp_server_versions RENAME TO mcp_server_versions;
CREATE TRIGGER mcp_server_versions_immutable BEFORE UPDATE ON mcp_server_versions
  BEGIN SELECT RAISE(ABORT, 'server versions are immutable'); END;

CREATE TABLE new_mcp_server_secrets (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  vault_ref TEXT NOT NULL,
  confirmed_target TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, name)
) STRICT;
INSERT INTO new_mcp_server_secrets (server_id, name, vault_ref, confirmed_target, changed_at)
  SELECT server_id, name, vault_ref, confirmed_target, changed_at FROM mcp_server_secrets ORDER BY rowid;
DROP TABLE mcp_server_secrets;
ALTER TABLE new_mcp_server_secrets RENAME TO mcp_server_secrets;

-- Listings from the removed runner go, and with them the listings for the server's current address that they replaced:
-- those must not become current again. The server then shows no listed tools until the owner lists them again.
CREATE TABLE new_mcp_tool_listings (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  listed_version INTEGER NOT NULL,
  target TEXT NOT NULL,
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  listed_at INTEGER NOT NULL,
  accepted_at INTEGER,
  FOREIGN KEY (server_id, listed_version) REFERENCES mcp_server_versions(server_id, version) ON DELETE CASCADE
) STRICT;
WITH previous_address AS MATERIALIZED (
  SELECT s.id AS server_id, (
    SELECT coalesce(max(o.version), 0) FROM mcp_server_versions o WHERE o.server_id = s.id AND o.target <> (
      SELECT target FROM mcp_server_versions WHERE server_id = s.id ORDER BY version DESC LIMIT 1)) AS last_version
  FROM mcp_servers s
), runner AS MATERIALIZED (
  SELECT r.server_id, p.last_version, max(r.rowid) AS newest,
    max(CASE WHEN r.accepted_at IS NOT NULL THEN r.rowid END) AS newest_accepted
  FROM mcp_tool_listings r JOIN previous_address p ON p.server_id = r.server_id
  WHERE r.source <> 'listed' AND r.listed_version > p.last_version GROUP BY r.server_id
)
INSERT INTO new_mcp_tool_listings (seq, id, server_id, listed_version, target, tools_json, listed_at, accepted_at)
  SELECT l.rowid, l.id, l.server_id, l.listed_version, l.target, l.tools_json, l.listed_at, l.accepted_at
  FROM mcp_tool_listings l LEFT JOIN runner r ON r.server_id = l.server_id AND l.listed_version > r.last_version
    AND l.rowid < CASE WHEN l.accepted_at IS NULL THEN r.newest ELSE r.newest_accepted END
  WHERE l.source = 'listed' AND r.server_id IS NULL ORDER BY l.rowid;
DROP TABLE mcp_tool_listings;
ALTER TABLE new_mcp_tool_listings RENAME TO mcp_tool_listings;
CREATE INDEX mcp_tool_listings_by_version ON mcp_tool_listings (server_id, listed_version);

CREATE TABLE new_repository_sources (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  source TEXT NOT NULL CHECK (source IN ('work_items','pull_requests')),
  generation INTEGER NOT NULL,
  revision TEXT,
  fetched_at INTEGER,
  failed INTEGER NOT NULL CHECK (failed IN (0,1)),
  CHECK ((revision IS NULL) = (fetched_at IS NULL)),
  PRIMARY KEY (connection_id, source)
) STRICT;
INSERT INTO new_repository_sources (connection_id, source, generation, revision, fetched_at, failed)
  SELECT connection_id, source, generation, revision, fetched_at, failed FROM repository_sources ORDER BY rowid;
DROP TABLE repository_sources;
ALTER TABLE new_repository_sources RENAME TO repository_sources;

CREATE TABLE new_repository_rows (
  connection_id TEXT NOT NULL,
  source TEXT NOT NULL,
  view_state TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (connection_id, source, view_state, ordinal),
  FOREIGN KEY (connection_id,source) REFERENCES repository_sources(connection_id,source) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;
INSERT INTO new_repository_rows (connection_id, source, view_state, ordinal, payload)
  SELECT connection_id, source, view_state, ordinal, payload FROM repository_rows;
DROP TABLE repository_rows;
ALTER TABLE new_repository_rows RENAME TO repository_rows;

CREATE TABLE new_repository_sync (
  id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','completed','partial','failed')),
  problem_code TEXT,
  sources TEXT CHECK (sources IS NULL OR json_valid(sources)),
  created_at INTEGER NOT NULL,
  provision_artifact_branch INTEGER NOT NULL DEFAULT 0 CHECK (provision_artifact_branch IN (0, 1))
) STRICT;
INSERT INTO new_repository_sync (
    id, connection_id, user_id, generation, state, problem_code, sources, created_at, provision_artifact_branch
  )
  SELECT
    id, connection_id, user_id, generation, state, problem_code, sources, created_at, provision_artifact_branch
  FROM repository_sync ORDER BY rowid;
DROP TABLE repository_sync;
ALTER TABLE new_repository_sync RENAME TO repository_sync;
CREATE UNIQUE INDEX repository_sync_in_flight
  ON repository_sync(connection_id,generation) WHERE state IN ('queued','running');
CREATE INDEX repository_sync_queue ON repository_sync(state,created_at,id);

CREATE TABLE new_run_sessions (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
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
INSERT INTO new_run_sessions (
    seq, id, run_id, piece_id, role, work_mode, model, reasoning_effort, session_id, session_url, head_sha,
    pending_turn_id, provider_state, observed_at, read_marker, turn_ended_at, active, usage_source, ai_credits,
    premium_requests, created_at, updated_at, model_source
  )
  SELECT
    rowid, id, run_id, piece_id, role, work_mode, model, reasoning_effort, session_id, session_url, head_sha,
    pending_turn_id, provider_state, observed_at, read_marker, turn_ended_at, active, usage_source, ai_credits,
    premium_requests, created_at, updated_at, model_source
  FROM run_sessions ORDER BY rowid;
DROP TABLE run_sessions;
ALTER TABLE new_run_sessions RENAME TO run_sessions;
CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;
CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;
CREATE UNIQUE INDEX one_active_resolver ON run_sessions(run_id) WHERE role = 'resolver' AND active = 1;
CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;
CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
  WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';
CREATE UNIQUE INDEX run_session_run_identity ON run_sessions(run_id, id);
CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at);
CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at));
CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id);

CREATE TABLE new_run_effects (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
    'request_copilot_review', 'mark_ready', 'merge_pull', 'push_branch', 'create_pull', 'update_pull_body')),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, kind, subject),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL))
) STRICT;
INSERT INTO new_run_effects (
    seq, id, run_id, piece_id, kind, subject, state, provider_ref, problem_code, connection_generation, attempts,
    reserved_at, updated_at
  )
  SELECT
    rowid, id, run_id, piece_id, kind, subject, state, provider_ref, problem_code, connection_generation, attempts,
    reserved_at, updated_at
  FROM run_effects ORDER BY rowid;
DROP TABLE run_effects;
ALTER TABLE new_run_effects RENAME TO run_effects;
CREATE INDEX run_effects_unsettled ON run_effects(run_id) WHERE state IN ('in_flight', 'uncertain', 'failed');

CREATE TABLE new_run_local_turns (
  seq INTEGER PRIMARY KEY,
  session_row_id TEXT NOT NULL UNIQUE REFERENCES run_sessions(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  pass_kind TEXT NOT NULL CHECK (pass_kind IN ('planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
    'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence')),
  base_sha TEXT NOT NULL CHECK (length(base_sha) BETWEEN 40 AND 64),
  result_sha TEXT CHECK (result_sha IS NULL OR length(result_sha) BETWEEN 40 AND 64),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'aborted', 'timed_out')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 80),
  error_note TEXT CHECK (error_note IS NULL OR length(error_note) <= 2000),
  started_at INTEGER,
  ended_at INTEGER,
  heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  failure_category TEXT CHECK (failure_category IS NULL OR failure_category IN (
    'startup', 'auth', 'timeout', 'stalled', 'process_exit',
    'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'
  )),
  error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 2000),
  exit_code INTEGER,
  exit_signal TEXT CHECK (exit_signal IS NULL OR length(exit_signal) <= 32),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  tool_call_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_call_count >= 0),
  failed_tool_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_tool_count >= 0),
  prompt_summary TEXT CHECK (prompt_summary IS NULL OR length(prompt_summary) <= 500),
  last_output_excerpt TEXT CHECK (last_output_excerpt IS NULL OR length(last_output_excerpt) <= 1000),
  status_history_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(status_history_json) AND length(status_history_json) <= 16000),
  agent_package TEXT CHECK (agent_package IS NULL OR length(agent_package) BETWEEN 1 AND 64),
  agent_name TEXT CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 64),
  agent_skills_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(agent_skills_json) AND length(agent_skills_json) <= 4096),
  agent_scripts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(agent_scripts_json) AND length(agent_scripts_json) <= 4096)
) STRICT;
INSERT INTO new_run_local_turns (
    seq, session_row_id, run_id, pass_kind, base_sha, result_sha, status, error_code, error_note, started_at, ended_at,
    heartbeat_at, created_at, updated_at, failure_category, error_detail, exit_code, exit_signal, retry_count,
    tool_call_count, failed_tool_count, prompt_summary, last_output_excerpt, status_history_json, agent_package,
    agent_name, agent_skills_json, agent_scripts_json
  )
  SELECT
    rowid, session_row_id, run_id, pass_kind, base_sha, result_sha, status, error_code, error_note, started_at, ended_at,
    heartbeat_at, created_at, updated_at, failure_category, error_detail, exit_code, exit_signal, retry_count,
    tool_call_count, failed_tool_count, prompt_summary, last_output_excerpt, status_history_json, agent_package,
    agent_name, agent_skills_json, agent_scripts_json
  FROM run_local_turns ORDER BY rowid;
DROP TABLE run_local_turns;
ALTER TABLE new_run_local_turns RENAME TO run_local_turns;
CREATE INDEX run_local_turns_active ON run_local_turns(run_id) WHERE status IN ('queued', 'running');

CREATE TABLE new_management_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  provider TEXT NOT NULL CHECK (provider = 'github'),
  host TEXT NOT NULL,
  subject TEXT NOT NULL,
  registration_id TEXT NOT NULL
) STRICT;
INSERT INTO new_management_owner (singleton, provider, host, subject, registration_id)
  SELECT singleton, provider, host, subject, registration_id FROM management_owner ORDER BY rowid;
DROP TABLE management_owner;
ALTER TABLE new_management_owner RENAME TO management_owner;

CREATE TABLE new_management_pairing (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;
INSERT INTO new_management_pairing (singleton, digest, expires_at)
  SELECT singleton, digest, expires_at FROM management_pairing ORDER BY rowid;
DROP TABLE management_pairing;
ALTER TABLE new_management_pairing RENAME TO management_pairing;

CREATE TABLE new_management_claims (
  session_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
INSERT INTO new_management_claims (session_hash, expires_at)
  SELECT session_hash, expires_at FROM management_claims ORDER BY rowid;
DROP TABLE management_claims;
ALTER TABLE new_management_claims RENAME TO management_claims;

CREATE TABLE new_management_pair_attempts (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;
INSERT INTO new_management_pair_attempts (singleton, window, attempts)
  SELECT singleton, window, attempts FROM management_pair_attempts ORDER BY rowid;
DROP TABLE management_pair_attempts;
ALTER TABLE new_management_pair_attempts RENAME TO management_pair_attempts;

CREATE TABLE new_management_flows (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','ready','complete','cancelled','expired','failed')),
  context TEXT NOT NULL CHECK (json_valid(context)),
  credential_ref TEXT,
  expires_at INTEGER NOT NULL,
  next_poll INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL
) STRICT;
INSERT INTO new_management_flows (id, session_hash, state, context, credential_ref, expires_at, next_poll, interval_ms)
  SELECT id, session_hash, state, context, credential_ref, expires_at, next_poll, interval_ms FROM management_flows ORDER BY rowid;
DROP TABLE management_flows;
ALTER TABLE new_management_flows RENAME TO management_flows;
CREATE UNIQUE INDEX management_one_active_flow ON management_flows (session_hash) WHERE state IN ('pending','ready');
CREATE INDEX management_poll_queue ON management_flows (state,next_poll);

CREATE TABLE new_management_flow_admission (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;
INSERT INTO new_management_flow_admission (singleton, window, attempts)
  SELECT singleton, window, attempts FROM management_flow_admission ORDER BY rowid;
DROP TABLE management_flow_admission;
ALTER TABLE new_management_flow_admission RENAME TO management_flow_admission;

CREATE TABLE new_management_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL,
  repository_enabled INTEGER NOT NULL CHECK (repository_enabled IN (0,1)),
  team_runs TEXT NOT NULL DEFAULT 'all' CHECK (team_runs IN ('off', 'factory_managed', 'all')),
  visual_evidence_enabled INTEGER NOT NULL DEFAULT 0 CHECK (visual_evidence_enabled IN (0, 1)),
  factory_managed_max_concurrent INTEGER NOT NULL DEFAULT 2 CHECK (factory_managed_max_concurrent BETWEEN 1 AND 8)
) STRICT;
INSERT INTO new_management_settings (
    singleton, version, repository_enabled, team_runs, visual_evidence_enabled, factory_managed_max_concurrent
  )
  SELECT
    singleton, version, repository_enabled, team_runs, visual_evidence_enabled, factory_managed_max_concurrent
  FROM management_settings ORDER BY rowid;
DROP TABLE management_settings;
ALTER TABLE new_management_settings RENAME TO management_settings;

CREATE TABLE new_management_audit (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  object_type TEXT,
  object_id TEXT,
  object_version INTEGER
) STRICT;
INSERT INTO new_management_audit (id, actor, action, occurred_at, object_type, object_id, object_version)
  SELECT id, actor, action, occurred_at, object_type, object_id, object_version FROM management_audit ORDER BY rowid;
DROP TABLE management_audit;
ALTER TABLE new_management_audit RENAME TO management_audit;

CREATE TABLE new_skills (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
INSERT INTO new_skills (id, name, origin, archived_at, created_at)
  SELECT id, name, origin, archived_at, created_at FROM skills ORDER BY rowid;
DROP TABLE skills;
ALTER TABLE new_skills RENAME TO skills;
CREATE UNIQUE INDEX skills_unique_name ON skills (lower(name));

CREATE TABLE new_skill_versions (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  description TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_id, version)
) STRICT;
INSERT INTO new_skill_versions (
    skill_id, version, content_hash, description, hidden_characters, author, source_release, note, created_at
  )
  SELECT
    skill_id, version, content_hash, description, hidden_characters, author, source_release, note, created_at
  FROM skill_versions ORDER BY rowid;
DROP TABLE skill_versions;
ALTER TABLE new_skill_versions RENAME TO skill_versions;
CREATE TRIGGER skill_versions_immutable BEFORE UPDATE ON skill_versions
  BEGIN SELECT RAISE(ABORT, 'skill versions are immutable'); END;

CREATE TABLE new_skill_files (
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  encoding TEXT NOT NULL CHECK (encoding IN ('text', 'base64')),
  content BLOB NOT NULL,
  PRIMARY KEY (skill_id, version, path),
  FOREIGN KEY (skill_id, version) REFERENCES skill_versions(skill_id, version) ON DELETE CASCADE
) STRICT;
INSERT INTO new_skill_files (skill_id, version, path, encoding, content)
  SELECT skill_id, version, path, encoding, content FROM skill_files ORDER BY rowid;
DROP TABLE skill_files;
ALTER TABLE new_skill_files RENAME TO skill_files;
CREATE TRIGGER skill_files_immutable BEFORE UPDATE ON skill_files
  BEGIN SELECT RAISE(ABORT, 'skill files are immutable'); END;

-- Deleting a parent row looks for its children through these.
CREATE INDEX run_review_rounds_by_reviewer ON run_review_rounds(reviewer_session);

CREATE VIEW current_connections AS
  SELECT id, repo_id, user_id, identity_id, connected_at, generation
  FROM repo_connections WHERE retired_at IS NULL AND removal_requested_at IS NULL;
