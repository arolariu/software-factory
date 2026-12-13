ALTER TABLE management_settings
  ADD COLUMN factory_managed_max_concurrent INTEGER NOT NULL DEFAULT 2
  CHECK (factory_managed_max_concurrent BETWEEN 1 AND 8);
