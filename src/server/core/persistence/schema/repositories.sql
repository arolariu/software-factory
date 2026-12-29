-- Issues and pull requests cached from the provider, and the Sync operations that refresh them.

CREATE TABLE repository_sources (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  source TEXT NOT NULL CHECK (source IN ('work_items','pull_requests')),
  generation INTEGER NOT NULL,
  revision TEXT,
  fetched_at INTEGER,
  failed INTEGER NOT NULL CHECK (failed IN (0,1)),
  CHECK ((revision IS NULL) = (fetched_at IS NULL)),
  PRIMARY KEY (connection_id, source)
) STRICT;

CREATE TABLE repository_rows (
  connection_id TEXT NOT NULL,
  source TEXT NOT NULL,
  view_state TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (connection_id, source, view_state, ordinal),
  FOREIGN KEY (connection_id,source) REFERENCES repository_sources(connection_id,source) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;

CREATE TABLE repository_sync (
  id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','completed','partial','failed')),
  problem_code TEXT,
  created_at INTEGER NOT NULL,
  provision_artifact_branch INTEGER NOT NULL DEFAULT 0 CHECK (provision_artifact_branch IN (0, 1)),
  snapshot_only INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_only IN (0,1) AND (snapshot_only=0 OR provision_artifact_branch=0))
) STRICT;
CREATE UNIQUE INDEX repository_sync_in_flight
  ON repository_sync(connection_id,generation) WHERE state IN ('queued','running');
CREATE INDEX repository_sync_queue ON repository_sync(state,created_at,id);

CREATE TABLE repository_sync_sources (
  sync_id TEXT NOT NULL REFERENCES repository_sync(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (sync_id, ordinal)
) STRICT, WITHOUT ROWID;
