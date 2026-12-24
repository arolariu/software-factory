ALTER TABLE run_sessions ADD COLUMN model_source TEXT
  CHECK (model_source IS NULL OR model_source IN ('configured', 'provider'));
