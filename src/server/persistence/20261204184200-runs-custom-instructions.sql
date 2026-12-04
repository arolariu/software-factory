ALTER TABLE runs ADD COLUMN custom_instructions TEXT
  CHECK (custom_instructions IS NULL OR length(custom_instructions) BETWEEN 1 AND 4000);
