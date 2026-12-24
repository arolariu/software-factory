ALTER TABLE run_defaults ADD COLUMN merger_model TEXT
  CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128);

ALTER TABLE runs ADD COLUMN merger_model TEXT
  CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128);
