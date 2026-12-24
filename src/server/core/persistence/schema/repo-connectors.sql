-- Connector profiles, the authority behind each connection, and Classic Git repositories on this machine.

CREATE TABLE connector_profiles (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  kind TEXT NOT NULL CHECK (kind IN ('github', 'github_enterprise', 'azure_devops')),
  label TEXT NOT NULL CHECK (length(label) > 0),
  hostname TEXT NOT NULL,
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  tenant_id TEXT,
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, generation),
  UNIQUE (id, user_id, generation),
  CHECK ((kind = 'azure_devops') = (tenant_id IS NOT NULL))
) STRICT;

CREATE TABLE repo_connector_bindings (
  connection_id TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  user_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL,
  native_repository_id TEXT NOT NULL CHECK (length(native_repository_id) > 0),
  grant_id TEXT NOT NULL,
  registration_fingerprint TEXT NOT NULL CHECK (length(registration_fingerprint) = 64),
  principal_id TEXT NOT NULL CHECK (length(principal_id) > 0),
  principal_fingerprint TEXT NOT NULL CHECK (length(principal_fingerprint) = 64),
  project_id TEXT CHECK (project_id IS NULL OR length(project_id) > 0),
  area_path TEXT CHECK (area_path IS NULL OR length(area_path) > 0),
  default_work_item_type TEXT CHECK (default_work_item_type IS NULL OR length(default_work_item_type) > 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, connection_generation),
  FOREIGN KEY (connection_id, repo_id, user_id, identity_id) REFERENCES repo_connections(id, repo_id, user_id, identity_id),
  FOREIGN KEY (profile_id, user_id, profile_generation) REFERENCES connector_profiles(id, user_id, generation),
  FOREIGN KEY (grant_id, user_id) REFERENCES identity_grant_bindings(grant_id, user_id)
) STRICT;

CREATE TABLE local_git_selections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  root TEXT NOT NULL,
  fs_identity TEXT NOT NULL,
  label TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE local_git_bindings (
  connection_id TEXT PRIMARY KEY REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  repository_id TEXT NOT NULL,
  root TEXT NOT NULL,
  git_dir TEXT NOT NULL,
  fs_identity TEXT NOT NULL,
  bare INTEGER NOT NULL CHECK (bare IN (0,1)),
  target_branch TEXT NOT NULL,
  artifact_branch TEXT NOT NULL,
  head TEXT NOT NULL CHECK (length(head)=40 AND head NOT GLOB '*[^0-9a-f]*'),
  UNIQUE (user_id, repository_id),
  UNIQUE (user_id, fs_identity)
) STRICT;

CREATE TABLE local_git_operations (
  user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  old_head TEXT,
  intended_head TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  state TEXT NOT NULL CHECK (state IN ('prepared','confirmed','failed')),
  PRIMARY KEY (user_id,request_id)
) STRICT;
CREATE UNIQUE INDEX local_git_prepared ON local_git_operations(user_id,repository_id) WHERE state='prepared';

-- A confirmed write is final.
CREATE TRIGGER local_git_operations_confirmed_final BEFORE UPDATE ON local_git_operations
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
