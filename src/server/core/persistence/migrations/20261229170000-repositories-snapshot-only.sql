ALTER TABLE repository_sync ADD COLUMN snapshot_only INTEGER NOT NULL DEFAULT 0
  CHECK (snapshot_only IN (0,1) AND (snapshot_only=0 OR provision_artifact_branch=0));
