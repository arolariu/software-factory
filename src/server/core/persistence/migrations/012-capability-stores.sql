ALTER TABLE management_audit ADD COLUMN object_type TEXT;
ALTER TABLE management_audit ADD COLUMN object_id TEXT;
ALTER TABLE management_audit ADD COLUMN object_version INTEGER;

CREATE TABLE skills (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX skills_unique_name ON skills (lower(name));
CREATE TABLE skill_versions (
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
);
CREATE TABLE skill_files (
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  encoding TEXT NOT NULL CHECK (encoding IN ('text', 'base64')),
  content BLOB NOT NULL,
  PRIMARY KEY (skill_id, version, path),
  FOREIGN KEY (skill_id, version) REFERENCES skill_versions(skill_id, version) ON DELETE CASCADE
);
CREATE TRIGGER skill_versions_immutable BEFORE UPDATE ON skill_versions
  BEGIN SELECT RAISE(ABORT, 'skill versions are immutable'); END;
CREATE TRIGGER skill_files_immutable BEFORE UPDATE ON skill_files
  BEGIN SELECT RAISE(ABORT, 'skill files are immutable'); END;

CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX mcp_servers_unique_name ON mcp_servers (lower(name));
CREATE TABLE mcp_server_versions (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  transport TEXT NOT NULL CHECK (transport IN ('local', 'http', 'sse', 'builtin')),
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

CREATE TABLE default_loadout_settings (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL CHECK (version > 0)
);
CREATE TABLE default_loadout_skills (
  user_id TEXT NOT NULL REFERENCES default_loadout_settings(user_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
  skill_id TEXT NOT NULL REFERENCES skills(id),
  PRIMARY KEY (user_id, role, skill_id)
);
CREATE INDEX default_loadout_skills_by_skill ON default_loadout_skills (skill_id);
CREATE TABLE default_loadout_tools (
  user_id TEXT NOT NULL REFERENCES default_loadout_settings(user_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
  server_id TEXT NOT NULL REFERENCES mcp_servers(id),
  tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 128),
  PRIMARY KEY (user_id, role, server_id, tool)
);
CREATE INDEX default_loadout_tools_by_server ON default_loadout_tools (server_id);
