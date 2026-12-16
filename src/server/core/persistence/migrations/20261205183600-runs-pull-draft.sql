ALTER TABLE runs
ADD COLUMN pull_draft INTEGER CHECK (pull_draft IS NULL OR pull_draft IN (0, 1));
