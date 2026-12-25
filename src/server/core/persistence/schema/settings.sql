-- The owner of this installation, its settings, device sign-in and the audit log.

CREATE TABLE management_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  provider TEXT NOT NULL CHECK (provider = 'github'),
  host TEXT NOT NULL,
  subject TEXT NOT NULL,
  registration_id TEXT NOT NULL
) STRICT;

CREATE TABLE management_pairing (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE management_claims (
  session_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE management_pair_attempts (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;

CREATE TABLE management_flows (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','ready','complete','cancelled','expired','failed')),
  host TEXT NOT NULL,
  binding TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('portal','repository','copilot')),
  requester_id TEXT,
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  credential_ref TEXT,
  expires_at INTEGER NOT NULL,
  next_poll INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX management_one_active_flow ON management_flows (session_hash) WHERE state IN ('pending','ready');
CREATE INDEX management_poll_queue ON management_flows (state,next_poll);

CREATE TABLE management_flow_admission (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;

CREATE TABLE management_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL,
  repository_enabled INTEGER NOT NULL CHECK (repository_enabled IN (0,1)),
  team_runs TEXT NOT NULL DEFAULT 'all' CHECK (team_runs IN ('off', 'factory_managed', 'all')),
  visual_evidence_enabled INTEGER NOT NULL DEFAULT 0 CHECK (visual_evidence_enabled IN (0, 1)),
  factory_managed_max_concurrent INTEGER NOT NULL DEFAULT 2 CHECK (factory_managed_max_concurrent BETWEEN 1 AND 8)
) STRICT;

CREATE TABLE management_audit (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  object_type TEXT,
  object_id TEXT,
  object_version INTEGER
) STRICT;

CREATE TABLE factory_instance (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  instance_id TEXT NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 128),
  device_label TEXT NOT NULL CHECK (length(device_label) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
