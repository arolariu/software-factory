-- MCP server definitions, references to their secrets, and the tools they listed.

CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin = 'owner'),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  owner_plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE
);
CREATE INDEX mcp_servers_by_owner_plugin ON mcp_servers (owner_plugin_id) WHERE owner_plugin_id IS NOT NULL;
CREATE UNIQUE INDEX mcp_servers_unique_name ON mcp_servers (lower(name));

CREATE TABLE mcp_server_versions (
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
);
CREATE TRIGGER mcp_server_versions_immutable BEFORE UPDATE ON mcp_server_versions
  BEGIN SELECT RAISE(ABORT, 'server versions are immutable'); END;

CREATE TABLE mcp_server_secrets (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  vault_ref TEXT NOT NULL,
  confirmed_target TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, name)
);

CREATE TABLE mcp_tool_listings (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  listed_version INTEGER NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('listed', 'runner')),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  listed_at INTEGER NOT NULL,
  accepted_at INTEGER,
  FOREIGN KEY (server_id, listed_version) REFERENCES mcp_server_versions(server_id, version) ON DELETE CASCADE
);
CREATE INDEX mcp_tool_listings_by_version ON mcp_tool_listings (server_id, listed_version);
CREATE TRIGGER mcp_tool_listings_current_insert BEFORE INSERT ON mcp_tool_listings
  WHEN NEW.source <> 'listed'
  BEGIN SELECT RAISE(ABORT, 'historical tool listings are read-only'); END;
CREATE TRIGGER mcp_tool_listings_current_update BEFORE UPDATE ON mcp_tool_listings
  WHEN OLD.source <> 'listed' OR NEW.source <> 'listed'
  BEGIN SELECT RAISE(ABORT, 'historical tool listings are read-only'); END;
