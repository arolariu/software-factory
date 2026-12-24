-- Who may use the factory, the repositories they connected and references to their credentials. The secrets themselves are in the vault.

CREATE TABLE users (
  id TEXT NOT NULL PRIMARY KEY
) STRICT;

CREATE TABLE identities (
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

CREATE TABLE delegated_grants (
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

CREATE TABLE copilot_defaults (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  account_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'copilot' CHECK (purpose = 'copilot'),
  FOREIGN KEY (account_id, user_id, purpose) REFERENCES delegated_grants(id, user_id, purpose)
) STRICT;

CREATE TABLE portal_sessions (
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
CREATE INDEX portal_sessions_expiry ON portal_sessions (expires_at);

CREATE TABLE oauth_intents (
  state_hash TEXT PRIMARY KEY NOT NULL,
  session_hash TEXT NOT NULL REFERENCES portal_sessions(session_hash) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure-devops')),
  host_id TEXT NOT NULL,
  registration_binding TEXT NOT NULL,
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX oauth_intents_by_session ON oauth_intents (session_hash);
CREATE INDEX oauth_intents_expiry ON oauth_intents (expires_at);

CREATE TABLE identity_grant_bindings (
  grant_id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('repository', 'copilot')),
  registration_fingerprint TEXT NOT NULL CHECK (length(registration_fingerprint) = 64),
  principal_id TEXT NOT NULL CHECK (length(principal_id) > 0),
  principal_fingerprint TEXT NOT NULL CHECK (length(principal_fingerprint) = 64),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (grant_id, user_id, identity_id, purpose) REFERENCES delegated_grants(id, user_id, identity_id, purpose),
  UNIQUE (grant_id, user_id)
) STRICT;

CREATE TABLE identity_linked_flows (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_hash TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation > 0),
  purpose TEXT NOT NULL CHECK (purpose IN ('repository', 'copilot')),
  host_id TEXT NOT NULL,
  registration_binding TEXT NOT NULL CHECK (length(registration_binding) = 64),
  intent_json TEXT CHECK (intent_json IS NULL OR json_valid(intent_json)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'authorized', 'failed')),
  grant_id TEXT REFERENCES delegated_grants(id),
  reason_code TEXT,
  credential_ref TEXT,
  cleanup_ref TEXT,
  expires_at INTEGER NOT NULL,
  next_poll INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL CHECK (interval_ms >= 0),
  created_at INTEGER NOT NULL,
  CHECK ((state = 'authorized') = (grant_id IS NOT NULL)),
  CHECK ((state = 'failed') = (reason_code IS NOT NULL))
) STRICT;
CREATE INDEX identity_linked_flows_pending ON identity_linked_flows(expires_at) WHERE state = 'pending';

CREATE TABLE identity_retired_credentials (
  credential_ref TEXT PRIMARY KEY
) STRICT;

CREATE TABLE repositories (
  id TEXT NOT NULL PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure_devops', 'local_git')),
  canonical_host TEXT NOT NULL,
  provider_scope TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  UNIQUE (provider, canonical_host, provider_scope, provider_repo_id)
) STRICT;

CREATE TABLE repo_connections (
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
CREATE UNIQUE INDEX one_current_connection_per_user_repo ON repo_connections (user_id, repo_id) WHERE retired_at IS NULL;
-- Connections that new work may use.
CREATE VIEW current_connections AS
  SELECT id, repo_id, user_id, identity_id, connected_at, generation
  FROM repo_connections WHERE retired_at IS NULL AND removal_requested_at IS NULL;

CREATE TABLE connection_access (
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
