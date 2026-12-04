ALTER TABLE runs ADD COLUMN pull_head_ref TEXT
  CHECK (pull_head_ref IS NULL OR length(pull_head_ref) BETWEEN 1 AND 200);
ALTER TABLE runs ADD COLUMN stop_disposition TEXT
  CHECK (stop_disposition IS NULL OR stop_disposition IN ('abandon', 'draft', 'close'));
ALTER TABLE runs ADD COLUMN stop_pull_branch TEXT
  CHECK (stop_pull_branch IS NULL OR length(stop_pull_branch) BETWEEN 1 AND 200);
ALTER TABLE runs ADD COLUMN stop_cleanup_state TEXT
  CHECK (stop_cleanup_state IS NULL OR stop_cleanup_state IN ('pending', 'succeeded', 'failed'));
ALTER TABLE runs ADD COLUMN stop_cleanup_message TEXT
  CHECK (stop_cleanup_message IS NULL OR length(stop_cleanup_message) <= 1000);
