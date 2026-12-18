CREATE TABLE identity_grant_bindings (
  grant_id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('repository', 'copilot')),
  registration_fingerprint TEXT NOT NULL CHECK (length(registration_fingerprint) = 64),
  principal_id TEXT NOT NULL CHECK (length(principal_id) > 0),
  principal_fingerprint TEXT NOT NULL CHECK (length(principal_fingerprint) = 64),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (grant_id, user_id, identity_id, purpose)
    REFERENCES delegated_grants(id, user_id, identity_id, purpose),
  UNIQUE (grant_id, user_id)
) STRICT;
