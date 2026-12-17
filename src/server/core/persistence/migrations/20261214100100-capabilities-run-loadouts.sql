CREATE TABLE default_loadout_plugins (
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
  plugin_id TEXT NOT NULL REFERENCES plugins(id),
  PRIMARY KEY (user_id, role, plugin_id)
) STRICT;

CREATE INDEX default_loadout_plugins_by_plugin ON default_loadout_plugins (plugin_id);

CREATE TABLE run_loadouts (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (run_id, role)
) STRICT;

CREATE TABLE run_loadout_items (
  run_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  item_kind TEXT NOT NULL CHECK (item_kind IN ('skill', 'plugin', 'mcp_tool', 'built_in_tool', 'file')),
  delivered_name TEXT NOT NULL CHECK (length(delivered_name) BETWEEN 1 AND 256),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 128),
  source_version INTEGER CHECK (source_version IS NULL OR source_version > 0),
  server_tool_name TEXT CHECK (server_tool_name IS NULL OR length(server_tool_name) BETWEEN 1 AND 128),
  schema_hash TEXT CHECK (schema_hash IS NULL OR (length(schema_hash) = 64 AND schema_hash NOT GLOB '*[^0-9a-f]*')),
  definition_json TEXT CHECK (definition_json IS NULL OR json_valid(definition_json)),
  PRIMARY KEY (run_id, role, item_kind, delivered_name),
  FOREIGN KEY (run_id, role) REFERENCES run_loadouts(run_id, role) ON DELETE CASCADE
) STRICT;

CREATE TABLE run_loadout_blobs (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  content BLOB NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;
