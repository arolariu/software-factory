CREATE TABLE repositories_local (
  id TEXT NOT NULL PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure_devops', 'local_git')),
  canonical_host TEXT NOT NULL,
  provider_scope TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  UNIQUE (provider, canonical_host, provider_scope, provider_repo_id)
);
INSERT INTO repositories_local
  SELECT id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url,name FROM repositories;
DROP TABLE repositories;
ALTER TABLE repositories_local RENAME TO repositories;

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
  result TEXT NOT NULL CHECK (json_valid(result)),
  state TEXT NOT NULL CHECK (state IN ('prepared','confirmed','failed')),
  PRIMARY KEY (user_id,request_id)
) STRICT;
CREATE UNIQUE INDEX local_git_prepared ON local_git_operations(user_id,repository_id)
  WHERE state='prepared';
