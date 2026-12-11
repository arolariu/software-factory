CREATE TABLE byoc_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  gateway_key_ref TEXT,
  gateway_port INTEGER CHECK (gateway_port IS NULL OR gateway_port BETWEEN 1 AND 65535),
  relay_mode TEXT NOT NULL DEFAULT 'none' CHECK (relay_mode IN ('none', 'n0', 'url')),
  relay_url TEXT CHECK (
    (relay_mode = 'url' AND relay_url IS NOT NULL AND relay_url LIKE 'https://%')
    OR (relay_mode <> 'url' AND relay_url IS NULL)
  ),
  account_session_limit INTEGER NOT NULL DEFAULT 3 CHECK (account_session_limit BETWEEN 1 AND 64),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE runners (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  public_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos', 'linux')),
  arch TEXT NOT NULL CHECK (arch IN ('x64', 'arm64')),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 64),
  protocol_version INTEGER NOT NULL CHECK (protocol_version >= 1),
  state TEXT NOT NULL CHECK (state IN ('needs_copilot', 'paired', 'unpaired')),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  metadata_revision INTEGER NOT NULL DEFAULT 0 CHECK (metadata_revision >= 0),
  capacity INTEGER NOT NULL DEFAULT 0 CHECK (capacity >= 0),
  running_sessions INTEGER NOT NULL DEFAULT 0 CHECK (running_sessions >= 0),
  parked_sessions INTEGER NOT NULL DEFAULT 0 CHECK (parked_sessions >= 0),
  link_path TEXT CHECK (link_path IS NULL OR link_path IN ('direct', 'relay')),
  connected_at INTEGER,
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  unpaired_at INTEGER,
  CHECK (
    (state = 'unpaired' AND unpaired_at IS NOT NULL AND is_default = 0)
    OR (state <> 'unpaired' AND unpaired_at IS NULL)
  )
) STRICT;

CREATE UNIQUE INDEX one_default_runner_per_user
  ON runners(user_id) WHERE is_default = 1 AND state <> 'unpaired';

CREATE TABLE runner_pairings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  secret_hash TEXT NOT NULL UNIQUE CHECK (length(secret_hash) = 64),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'needs_copilot', 'paired', 'expired')),
  expires_at INTEGER NOT NULL,
  runner_id TEXT REFERENCES runners(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (state IN ('needs_copilot', 'paired') AND runner_id IS NOT NULL)
    OR (state IN ('waiting', 'expired') AND runner_id IS NULL)
  )
) STRICT;

CREATE TABLE runner_copilot_flows (
  id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL REFERENCES runners(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  session_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'complete', 'cancelled', 'expired', 'failed')),
  credential_ref TEXT,
  expires_at INTEGER NOT NULL,
  next_poll INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX one_active_copilot_flow_per_runner
  ON runner_copilot_flows(runner_id) WHERE state IN ('pending', 'ready');

CREATE TABLE runner_artifact_publications (
  runner_id TEXT NOT NULL REFERENCES runners(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  published_revision INTEGER NOT NULL DEFAULT 0 CHECK (published_revision >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (runner_id, connection_id)
) STRICT;

CREATE TABLE runner_artifact_snapshots (
  runner_id TEXT NOT NULL REFERENCES runners(id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (runner_id, revision)
) STRICT;
