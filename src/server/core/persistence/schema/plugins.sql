-- Plugins and their immutable versions.

CREATE TABLE plugins (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  description TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('authored', 'archive')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX plugins_unique_name ON plugins (lower(name));

CREATE TABLE plugin_versions (
  plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  tree_hash TEXT NOT NULL CHECK (length(tree_hash) = 64),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('authored', 'archive')),
  source_archive_sha256 TEXT CHECK (source_archive_sha256 IS NULL OR length(source_archive_sha256) = 64),
  description TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  agent_count INTEGER NOT NULL CHECK (agent_count >= 0),
  skill_count INTEGER NOT NULL CHECK (skill_count >= 0),
  mcp_server_count INTEGER NOT NULL CHECK (mcp_server_count >= 0),
  doc_count INTEGER NOT NULL CHECK (doc_count >= 0),
  script_count INTEGER NOT NULL CHECK (script_count >= 0),
  unsupported_count INTEGER NOT NULL CHECK (unsupported_count >= 0),
  author TEXT NOT NULL CHECK (author IN ('owner')),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version)
) STRICT;
CREATE TRIGGER plugin_versions_immutable BEFORE UPDATE ON plugin_versions
  BEGIN SELECT RAISE(ABORT, 'plugin versions are immutable'); END;

CREATE TABLE plugin_files (
  plugin_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('100644', '100755')),
  encoding TEXT NOT NULL CHECK (encoding IN ('text', 'base64')),
  content BLOB NOT NULL,
  part_kind TEXT NOT NULL CHECK (part_kind IN ('agent', 'skill', 'mcp_server', 'instructions', 'doc', 'script', 'manifest', 'unsupported')),
  PRIMARY KEY (plugin_id, version, path),
  FOREIGN KEY (plugin_id, version) REFERENCES plugin_versions(plugin_id, version) ON DELETE CASCADE
) STRICT;
CREATE TRIGGER plugin_files_immutable BEFORE UPDATE ON plugin_files
  BEGIN SELECT RAISE(ABORT, 'plugin files are immutable'); END;
