CREATE TABLE factory_instance (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  instance_id TEXT NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 128),
  device_label TEXT NOT NULL CHECK (length(device_label) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
