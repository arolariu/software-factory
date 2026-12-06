ALTER TABLE run_review_rounds ADD COLUMN dangling_fix_started_at INTEGER
  CHECK (dangling_fix_started_at IS NULL OR dangling_fix_started_at >= 0);
ALTER TABLE run_review_rounds ADD COLUMN dangling_fix_submitted_at INTEGER
  CHECK (dangling_fix_submitted_at IS NULL OR dangling_fix_submitted_at >= 0);
