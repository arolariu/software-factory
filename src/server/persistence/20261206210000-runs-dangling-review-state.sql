ALTER TABLE run_review_rounds ADD COLUMN dangling_fix_state TEXT
  CHECK (dangling_fix_state IS NULL OR dangling_fix_state IN ('pending', 'running', 'finished'));
ALTER TABLE run_review_rounds ADD COLUMN dangling_fix_outcome TEXT
  CHECK (dangling_fix_outcome IS NULL OR dangling_fix_outcome IN ('no_op', 'completed', 'failed'));
ALTER TABLE run_review_rounds ADD COLUMN dangling_fix_problem_code TEXT
  CHECK (dangling_fix_problem_code IS NULL OR length(dangling_fix_problem_code) BETWEEN 1 AND 80);
