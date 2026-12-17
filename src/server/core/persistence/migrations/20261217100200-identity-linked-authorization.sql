CREATE TABLE identity_linked_flows (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_hash TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation > 0),
  purpose TEXT NOT NULL CHECK (purpose IN ('repository', 'copilot')),
  host_id TEXT NOT NULL,
  registration_binding TEXT NOT NULL CHECK (length(registration_binding) = 64),
  intent_json TEXT CHECK (intent_json IS NULL OR json_valid(intent_json)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'authorized', 'failed')),
  grant_id TEXT REFERENCES delegated_grants(id),
  reason_code TEXT,
  credential_ref TEXT,
  cleanup_ref TEXT,
  expires_at INTEGER NOT NULL,
  next_poll INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL CHECK (interval_ms >= 0),
  created_at INTEGER NOT NULL,
  CHECK ((state = 'authorized') = (grant_id IS NOT NULL)),
  CHECK ((state = 'failed') = (reason_code IS NOT NULL))
) STRICT;
CREATE INDEX identity_linked_flows_pending
  ON identity_linked_flows(expires_at) WHERE state = 'pending';
