CREATE TABLE runner_copilot_grants (
  id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL UNIQUE REFERENCES runners(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  identity_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  registration_binding TEXT NOT NULL,
  credential_ref TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'needs_reauth', 'revoked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id),
  CHECK (
    (state = 'revoked' AND credential_ref IS NULL AND revoked_at IS NOT NULL)
    OR (state <> 'revoked' AND credential_ref IS NOT NULL AND revoked_at IS NULL)
  )
) STRICT;
