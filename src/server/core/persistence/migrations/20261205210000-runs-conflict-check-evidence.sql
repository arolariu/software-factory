ALTER TABLE run_conflict_stages
ADD COLUMN test_merge_base_sha TEXT
CHECK (test_merge_base_sha IS NULL OR length(test_merge_base_sha) BETWEEN 1 AND 200);

ALTER TABLE run_conflict_stages
ADD COLUMN test_merge_sha TEXT
CHECK (test_merge_sha IS NULL OR length(test_merge_sha) BETWEEN 1 AND 200);
