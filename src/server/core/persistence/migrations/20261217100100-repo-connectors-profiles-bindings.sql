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
CREATE INDEX connector_profiles_by_owner ON connector_profiles(user_id, id, generation DESC);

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
  FOREIGN KEY (connection_id, repo_id, user_id, identity_id)
    REFERENCES repo_connections(id, repo_id, user_id, identity_id),
  FOREIGN KEY (profile_id, user_id, profile_generation)
    REFERENCES connector_profiles(id, user_id, generation),
  FOREIGN KEY (grant_id, user_id) REFERENCES identity_grant_bindings(grant_id, user_id)
) STRICT;
CREATE INDEX repo_connector_bindings_by_profile
  ON repo_connector_bindings(profile_id, profile_generation, connection_id);
