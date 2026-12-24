-- Agents and their immutable versions.

CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  source_agent TEXT CHECK (source_agent IS NULL OR length(source_agent) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX agents_unique_name ON agents (lower(name));

CREATE TABLE agent_versions (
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
CREATE TRIGGER agent_versions_immutable BEFORE UPDATE ON agent_versions
  BEGIN SELECT RAISE(ABORT, 'agent versions are immutable'); END;
