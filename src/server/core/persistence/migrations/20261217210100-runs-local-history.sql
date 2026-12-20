CREATE TABLE run_local_history (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (path GLOB 'history/' || run_id || '/*'),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 524288 AND json_valid(CAST(bytes AS TEXT))),
  PRIMARY KEY (run_id,path)
) STRICT;
