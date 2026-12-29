ALTER TABLE runs ADD COLUMN planning_base_json TEXT CHECK (planning_base_json IS NULL OR
  (json_valid(planning_base_json) AND length(planning_base_json) <= 4096));
