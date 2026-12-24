-- A frozen v56 database with synthetic rows, for upgrade tests.
-- Never edit it: it stands for databases that already exist.

CREATE TABLE agent_versions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  description TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('planning', 'implementation', 'review', 'merging', 'general')),
  model TEXT CHECK (model IS NULL OR length(model) BETWEEN 1 AND 128),
  skills_json TEXT NOT NULL CHECK (json_valid(skills_json)),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  agent_md TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  author TEXT NOT NULL CHECK (author IN ('release', 'owner')),
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  git_branch TEXT NOT NULL CHECK (length(git_branch) BETWEEN 1 AND 128),
  git_path TEXT NOT NULL CHECK (length(git_path) BETWEEN 1 AND 256),
  git_commit_sha TEXT CHECK (git_commit_sha IS NULL OR (length(git_commit_sha) = 40 AND git_commit_sha NOT GLOB '*[^0-9a-f]*')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, version)
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  source_agent TEXT CHECK (source_agent IS NULL OR length(source_agent) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL
);

CREATE TABLE artifact_branches (
  connection_id TEXT NOT NULL PRIMARY KEY REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  owner_alias TEXT CHECK (
    owner_alias IS NULL OR (
      length(owner_alias) BETWEEN 1 AND 39
      AND owner_alias NOT GLOB '*[^a-z0-9-]*'
      AND owner_alias NOT LIKE '-%'
      AND owner_alias NOT LIKE '%-'
      AND owner_alias NOT LIKE '%--%'
    )
  ),
  branch_name TEXT CHECK (
    branch_name IS NULL OR (owner_alias IS NOT NULL AND branch_name = 'software-factory-artifacts-' || owner_alias)
  ),
  manifest_version INTEGER NOT NULL DEFAULT 1 CHECK (manifest_version >= 1),
  state TEXT NOT NULL CHECK (state IN (
    'pending', 'provisioning', 'ready', 'drifted', 'unavailable', 'needs_recovery'
  )),
  reason_code TEXT CHECK (
    reason_code IS NULL OR reason_code IN (
      'MISSING_WRITE_PERMISSION',
      'EMPTY_REPOSITORY',
      'RULESET_BLOCKED',
      'PLATFORM_UNSUPPORTED',
      'EXTERNAL_COMMITS_DETECTED',
      'FOREIGN_BRANCH_CONTENT',
      'BRANCH_DELETED',
      'OWNER_ALIAS_UNAVAILABLE',
      'PROVISIONING_UNCERTAIN'
    )
  ),
  root_commit_sha TEXT CHECK (
    root_commit_sha IS NULL OR (length(root_commit_sha) BETWEEN 40 AND 64 AND root_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  last_factory_commit_sha TEXT CHECK (
    last_factory_commit_sha IS NULL OR (length(last_factory_commit_sha) BETWEEN 40 AND 64 AND last_factory_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  observed_head_sha TEXT CHECK (
    observed_head_sha IS NULL OR (length(observed_head_sha) BETWEEN 40 AND 64 AND observed_head_sha NOT GLOB '*[^0-9a-f]*')
  ),
  etag TEXT CHECK (etag IS NULL OR length(etag) BETWEEN 1 AND 512),
  last_verified_at INTEGER CHECK (last_verified_at IS NULL OR last_verified_at BETWEEN 0 AND 253402300799999),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999), last_hydrated_commit_sha TEXT CHECK (
  last_hydrated_commit_sha IS NULL
  OR (length(last_hydrated_commit_sha) BETWEEN 40 AND 64 AND last_hydrated_commit_sha NOT GLOB '*[^0-9a-f]*')
),
  CHECK (
    (owner_alias IS NOT NULL AND branch_name IS NOT NULL AND branch_name = 'software-factory-artifacts-' || owner_alias)
    OR
    (owner_alias IS NULL AND branch_name IS NULL
      AND state = 'needs_recovery' AND reason_code IS NOT NULL AND reason_code = 'OWNER_ALIAS_UNAVAILABLE'
      AND root_commit_sha IS NULL AND last_factory_commit_sha IS NULL AND observed_head_sha IS NULL)
  ),
  CHECK (
    (state IN ('pending', 'provisioning') AND reason_code IS NULL)
    OR (state = 'ready' AND reason_code IS NULL AND last_factory_commit_sha IS NOT NULL AND observed_head_sha IS NOT NULL)
    OR (state IN ('drifted', 'unavailable', 'needs_recovery') AND reason_code IS NOT NULL)
  )
) STRICT;

CREATE TABLE "artifact_effects" (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 128),
  namespace TEXT NOT NULL CHECK (namespace IN ('manifest', 'attachments', 'jobs')),
  operation TEXT NOT NULL CHECK (operation IN ('init_branch', 'put_artifact')),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  branch_name TEXT NOT NULL CHECK (
    length(branch_name) BETWEEN 28 AND 66
    AND branch_name GLOB 'software-factory-artifacts-*'
    AND substr(branch_name, 28) NOT GLOB '*[^a-z0-9-]*'
    AND substr(branch_name, 28) NOT LIKE '-%'
    AND substr(branch_name, 28) NOT LIKE '%-'
    AND substr(branch_name, 28) NOT LIKE '%--%'
  ),
  repository_path TEXT NOT NULL CHECK (
    length(repository_path) BETWEEN 1 AND 1024
    AND instr(repository_path, char(92)) = 0
    AND instr(repository_path, char(0)) = 0
    AND instr(repository_path, '//') = 0
    AND repository_path NOT LIKE '%/'
    AND repository_path NOT LIKE '%/.'
    AND repository_path NOT LIKE '%/./%'
    AND repository_path NOT LIKE '%/..'
    AND repository_path NOT LIKE '%/../%'
  ),
  display_name TEXT NOT NULL CHECK (
    length(display_name) BETWEEN 1 AND 120
    AND instr(display_name, '/') = 0
    AND instr(display_name, char(92)) = 0
  ),
  mime_type TEXT NOT NULL CHECK (
    length(mime_type) BETWEEN 3 AND 128
    AND instr(mime_type, '/') > 1
    AND mime_type NOT GLOB '*[^a-zA-Z0-9.+/-]*'
  ),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  content_digest TEXT NOT NULL CHECK (length(content_digest) = 64 AND content_digest NOT GLOB '*[^0-9a-f]*'),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 253),
  reference_url TEXT CHECK (reference_url IS NULL OR length(reference_url) BETWEEN 1 AND 4096),
  blob_sha TEXT CHECK (blob_sha IS NULL OR (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*')),
  commit_sha TEXT CHECK (commit_sha IS NULL OR (length(commit_sha) BETWEEN 40 AND 64 AND commit_sha NOT GLOB '*[^0-9a-f]*')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed', 'abandoned')),
  evidence_kind TEXT CHECK (evidence_kind IS NULL OR evidence_kind IN ('path_confirmed', 'path_absent', 'provider_unavailable')),
  evidence_provider_ref TEXT CHECK (evidence_provider_ref IS NULL OR length(evidence_provider_ref) BETWEEN 1 AND 512),
  evidence_path TEXT CHECK (evidence_path IS NULL OR length(evidence_path) BETWEEN 1 AND 1024),
  evidence_blob_sha TEXT CHECK (
    evidence_blob_sha IS NULL OR (length(evidence_blob_sha) BETWEEN 40 AND 64 AND evidence_blob_sha NOT GLOB '*[^0-9a-f]*')
  ),
  evidence_commit_sha TEXT CHECK (
    evidence_commit_sha IS NULL OR (length(evidence_commit_sha) BETWEEN 40 AND 64 AND evidence_commit_sha NOT GLOB '*[^0-9a-f]*')
  ),
  evidence_observed_at INTEGER CHECK (evidence_observed_at IS NULL OR evidence_observed_at BETWEEN 0 AND 253402300799999),
  reserved_at INTEGER NOT NULL CHECK (reserved_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (user_id, connection_id, scope_id, operation, request_id),
  CHECK (
    (operation = 'init_branch' AND namespace = 'manifest' AND repository_path = 'manifest.json')
    OR
    (operation = 'put_artifact' AND namespace IN ('attachments', 'jobs')
      AND repository_path GLOB (namespace || '/*')
      AND length(repository_path) > length(namespace) + 1)
  ),
  CHECK (
    (state = 'confirmed' AND blob_sha IS NOT NULL AND commit_sha IS NOT NULL
      AND evidence_kind IS NOT NULL AND evidence_kind = 'path_confirmed'
      AND evidence_path IS NOT NULL AND evidence_path = repository_path
      AND evidence_blob_sha IS NOT NULL AND evidence_blob_sha = blob_sha
      AND evidence_commit_sha IS NOT NULL AND evidence_commit_sha = commit_sha
      AND evidence_observed_at IS NOT NULL)
    OR
    (state <> 'confirmed' AND blob_sha IS NULL AND commit_sha IS NULL)
  ),
  CHECK ((state = 'confirmed') = (evidence_kind IS NOT NULL AND evidence_kind = 'path_confirmed'))
) STRICT;

CREATE TABLE artifact_metadata_outbox (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('work_item', 'run')),
  entity_key TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  repository_path TEXT NOT NULL,
  target_version INTEGER NOT NULL CHECK (target_version >= 1),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) BETWEEN 1 AND 80),
  next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, entity_kind, entity_key),
  CHECK (
    (
      entity_kind = 'work_item'
      AND length(entity_key) BETWEEN 1 AND 16
      AND substr(entity_key, 1, 1) BETWEEN '1' AND '9'
      AND entity_key NOT GLOB '*[^0-9]*'
      AND repository_path = 'work-items/' || entity_key || '.json'
    )
    OR
    (
      entity_kind = 'run'
      AND length(entity_key) BETWEEN 1 AND 128
      AND substr(entity_key, 1, 1) GLOB '[A-Za-z0-9]'
      AND entity_key NOT GLOB '*[^A-Za-z0-9_-]*'
      AND repository_path = 'runs/' || entity_key || '.json'
    )
  )
) STRICT;

CREATE TABLE artifact_ownership_holds (
  connection_id TEXT NOT NULL REFERENCES artifact_branches(connection_id) ON DELETE CASCADE,
  repository_path TEXT NOT NULL CHECK (repository_path GLOB 'runs/*.json'),
  PRIMARY KEY (connection_id, repository_path)
) STRICT;

CREATE TABLE attachment_batches (
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  batch_id TEXT NOT NULL CHECK (length(batch_id) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN ('active', 'publishing', 'published', 'abandoned')),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (user_id, connection_id, batch_id),
  CHECK ((state = 'published' AND issue_url IS NOT NULL) OR (state <> 'published' AND issue_url IS NULL))
) STRICT;

CREATE TABLE connection_access (
  connection_id TEXT PRIMARY KEY NOT NULL,
  repo_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'repository' CHECK (purpose = 'repository'),
  generation INTEGER NOT NULL CHECK (generation > 0),
  access_verified_at INTEGER,
  denied_at INTEGER,
  FOREIGN KEY (connection_id, repo_id, user_id, identity_id)
    REFERENCES repo_connections(id, repo_id, user_id, identity_id),
  FOREIGN KEY (grant_id, user_id, identity_id, purpose) REFERENCES delegated_grants(id, user_id, identity_id, purpose)
);

CREATE TABLE connector_profiles (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  kind TEXT NOT NULL CHECK (kind IN ('github', 'github_enterprise', 'azure_devops')),
  label TEXT NOT NULL CHECK (length(label) > 0),
  hostname TEXT NOT NULL,
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  tenant_id TEXT,
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, generation),
  UNIQUE (id, user_id, generation),
  CHECK ((kind = 'azure_devops') = (tenant_id IS NOT NULL))
) STRICT;

CREATE TABLE copilot_defaults (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  account_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'copilot' CHECK (purpose = 'copilot'),
  FOREIGN KEY (account_id, user_id, purpose) REFERENCES delegated_grants(id, user_id, purpose)
);

CREATE TABLE delegated_grants (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('portal', 'repository', 'copilot')),
  registration_binding TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  revoked_at INTEGER,
  superseded_by TEXT REFERENCES delegated_grants(id),
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id),
  UNIQUE (user_id, identity_id, host_id, purpose, registration_binding),
  UNIQUE (id, user_id, purpose),
  UNIQUE (id, user_id, identity_id, purpose)
);

CREATE TABLE factory_instance (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  instance_id TEXT NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 128),
  device_label TEXT NOT NULL CHECK (length(device_label) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE identities (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure_devops')),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '', avatar_url TEXT, login TEXT,
  UNIQUE (provider, issuer, subject),
  UNIQUE (id, user_id)
);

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

CREATE TABLE identity_retired_credentials (
  credential_ref TEXT PRIMARY KEY
) STRICT;

CREATE TABLE "issue_brainstorm_posts" (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  sequence INTEGER NOT NULL,
  round INTEGER NOT NULL,
  peer INTEGER CHECK (peer BETWEEN 1 AND 20),
  version INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('idea','guidance','proposal','revision','agree','object')),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 4000),
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (board_id,sequence)
) STRICT;

CREATE TABLE issue_brainstorm_publications (
  board_id TEXT PRIMARY KEY REFERENCES issue_brainstorms(id),
  effect_id TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved','in_flight','uncertain','confirmed','failed')),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at INTEGER NOT NULL,
  CHECK ((state='confirmed') = (result IS NOT NULL))
) STRICT;

CREATE TABLE issue_brainstorm_requests (
  owner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  sequence INTEGER NOT NULL,
  PRIMARY KEY (owner_id,request_id)
) STRICT;

CREATE TABLE issue_brainstorm_rounds (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  round INTEGER NOT NULL CHECK (round > 0),
  guidance_sequence INTEGER NOT NULL CHECK (guidance_sequence > 0),
  base_version INTEGER NOT NULL CHECK (base_version >= 0),
  context_digest TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
  stage TEXT NOT NULL CHECK (stage IN ('propose','verdict','draft','complete')),
  corrections INTEGER NOT NULL DEFAULT 0 CHECK (corrections BETWEEN 0 AND 3),
  PRIMARY KEY (board_id,round)
) STRICT;

CREATE TABLE issue_brainstorm_steps (
  board_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('propose','verdict','draft')),
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
  status TEXT NOT NULL CHECK (status IN ('working','correcting','failed','submitted')),
  corrected INTEGER NOT NULL DEFAULT 0 CHECK (corrected IN (0,1)),
  problem TEXT,
  post_sequence INTEGER,
  PRIMARY KEY (board_id,round,stage,peer),
  FOREIGN KEY (board_id,round) REFERENCES issue_brainstorm_rounds(board_id,round) ON DELETE CASCADE,
  FOREIGN KEY (board_id,post_sequence) REFERENCES issue_brainstorm_posts(board_id,sequence) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((status='submitted') = (post_sequence IS NOT NULL))
) STRICT;

CREATE TABLE issue_brainstorm_versions (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  version INTEGER NOT NULL,
  round INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  candidate TEXT NOT NULL CHECK (json_valid(candidate)),
  digest TEXT NOT NULL,
  PRIMARY KEY (board_id,version),
  UNIQUE (board_id,round)
) STRICT;

CREATE TABLE "issue_brainstorm_votes" (
  board_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  guidance_sequence INTEGER NOT NULL,
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
  verdict TEXT NOT NULL CHECK (verdict IN ('agree','object')),
  explanation TEXT NOT NULL CHECK (length(explanation) BETWEEN 1 AND 1000),
  PRIMARY KEY (board_id,version,guidance_sequence,peer),
  FOREIGN KEY (board_id,version) REFERENCES issue_brainstorm_versions(board_id,version)
) STRICT;

CREATE TABLE "issue_brainstorms" (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  provider TEXT NOT NULL CHECK (provider IN ('github','local_git')),
  repository_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
  seed TEXT CHECK (seed IS NULL OR json_valid(seed)),
  roster TEXT NOT NULL CHECK (json_valid(roster) AND json_array_length(roster) BETWEEN 2 AND 20),
  state TEXT NOT NULL CHECK (state IN ('discussing','paused','ready','archived','publishing','uncertain','published')),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  guidance_sequence INTEGER NOT NULL CHECK (guidance_sequence BETWEEN 1 AND sequence),
  round INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  remaining INTEGER NOT NULL DEFAULT 3 CHECK (remaining BETWEEN 0 AND 3),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  problem TEXT,
  updated_at INTEGER NOT NULL
, display_name TEXT
  CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 256)) STRICT;

CREATE TABLE job_branch_sync (
  connection_id TEXT NOT NULL PRIMARY KEY REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  synced_head_sha TEXT CHECK (
    synced_head_sha IS NULL OR (length(synced_head_sha) BETWEEN 40 AND 64 AND synced_head_sha NOT GLOB '*[^0-9a-f]*')
  ),
  last_synced_at INTEGER CHECK (last_synced_at IS NULL OR last_synced_at BETWEEN 0 AND 253402300799999),
  sync_error_code TEXT CHECK (sync_error_code IS NULL OR length(sync_error_code) BETWEEN 1 AND 80)
) STRICT;

CREATE TABLE job_draft_publish_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 63),
  run_key TEXT NOT NULL CHECK (length(run_key) BETWEEN 1 AND 64),
  draft_id TEXT NOT NULL CHECK (length(draft_id) BETWEEN 1 AND 64),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number >= 1),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (user_id, request_id),
  UNIQUE (connection_id, job_id, run_key, draft_id),
  CHECK (
    (state = 'confirmed' AND issue_number IS NOT NULL AND issue_url IS NOT NULL AND problem_code IS NULL)
    OR (state <> 'confirmed' AND issue_number IS NULL AND issue_url IS NULL)
  )
) STRICT;

CREATE TABLE job_github_launch_effects (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 63),
  run_key TEXT NOT NULL CHECK (length(run_key) BETWEEN 1 AND 64),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number >= 1),
  issue_url TEXT CHECK (issue_url IS NULL OR length(issue_url) BETWEEN 1 AND 4096),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  UNIQUE (connection_id, job_id, run_key),
  CHECK (
    (state = 'confirmed' AND issue_number IS NOT NULL AND issue_url IS NOT NULL AND problem_code IS NULL)
    OR (state <> 'confirmed' AND issue_number IS NULL AND issue_url IS NULL)
  )
) STRICT;

CREATE TABLE job_instance_meta (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  instance_id TEXT NOT NULL CHECK (
    length(instance_id) = 13
    AND instance_id GLOB 'inst-*'
    AND substr(instance_id, 6) NOT GLOB '*[^0-9a-f]*'
  ),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999)
) STRICT;

CREATE TABLE job_pending_completions (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  run_doc_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, job_id, run_key)
) STRICT;

CREATE TABLE "job_records" (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  description TEXT NOT NULL CHECK (length(description) <= 2000),
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'deleted')),
  current_version INTEGER NOT NULL CHECK (current_version >= 1),
  cron TEXT NOT NULL CHECK (length(cron) BETWEEN 1 AND 128),
  timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 128),
  target_branch TEXT NOT NULL CHECK (length(target_branch) BETWEEN 1 AND 255),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  skills_json TEXT NOT NULL CHECK (json_valid(skills_json) AND json(skills_json) = '[]'),
  mcp_servers_json TEXT NOT NULL CHECK (json_valid(mcp_servers_json) AND json(mcp_servers_json) = '[]'),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 40),
  updated_at TEXT NOT NULL CHECK (length(updated_at) BETWEEN 20 AND 40),
  deleted_at TEXT CHECK (deleted_at IS NULL OR length(deleted_at) BETWEEN 20 AND 40),
  last_schedule_error_code TEXT CHECK (last_schedule_error_code IS NULL OR length(last_schedule_error_code) BETWEEN 1 AND 80),
  last_schedule_error_at TEXT CHECK (last_schedule_error_at IS NULL OR length(last_schedule_error_at) BETWEEN 20 AND 40),
  PRIMARY KEY (connection_id, job_id),
  CHECK ((status = 'deleted' AND deleted_at IS NOT NULL) OR (status <> 'deleted' AND deleted_at IS NULL)),
  CHECK (
    (last_schedule_error_code IS NULL AND last_schedule_error_at IS NULL)
    OR (last_schedule_error_code IS NOT NULL AND last_schedule_error_at IS NOT NULL)
  )
) STRICT;

CREATE TABLE "job_runs" (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  run_key TEXT NOT NULL CHECK (length(run_key) BETWEEN 1 AND 64),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  run_number INTEGER NOT NULL CHECK (run_number >= 1),
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  scheduled_slot TEXT CHECK (scheduled_slot IS NULL OR length(scheduled_slot) BETWEEN 20 AND 40),
  version INTEGER NOT NULL CHECK (version >= 1),
  claimed_by_instance_id TEXT NOT NULL CHECK (length(claimed_by_instance_id) BETWEEN 1 AND 128),
  lease_expires_at TEXT NOT NULL CHECK (length(lease_expires_at) BETWEEN 20 AND 40),
  started_at TEXT NOT NULL CHECK (length(started_at) BETWEEN 20 AND 40),
  finished_at TEXT CHECK (finished_at IS NULL OR length(finished_at) BETWEEN 20 AND 40),
  duration_sec INTEGER NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  credits REAL CHECK (credits IS NULL OR credits >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'needs_decision', 'failed')),
  summary TEXT NOT NULL CHECK (length(summary) <= 2000),
  error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 4000),
  external_ref_json TEXT,
  input_snapshot_json TEXT,
  output_json TEXT,
  drafts_json TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, run_key),
  CHECK ((trigger = 'schedule' AND scheduled_slot IS NOT NULL) OR (trigger = 'manual' AND scheduled_slot IS NULL))
) STRICT;

CREATE TABLE job_versions (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  version INTEGER NOT NULL CHECK (version >= 1),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  saved_at TEXT NOT NULL CHECK (length(saved_at) BETWEEN 20 AND 40),
  note TEXT NOT NULL CHECK (length(note) <= 500),
  contract_json TEXT NOT NULL,
  instructions TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, version)
) STRICT;

CREATE TABLE local_git_bindings (
  connection_id TEXT PRIMARY KEY REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  repository_id TEXT NOT NULL,
  root TEXT NOT NULL,
  git_dir TEXT NOT NULL,
  fs_identity TEXT NOT NULL,
  bare INTEGER NOT NULL CHECK (bare IN (0,1)),
  target_branch TEXT NOT NULL,
  artifact_branch TEXT NOT NULL,
  head TEXT NOT NULL CHECK (length(head)=40 AND head NOT GLOB '*[^0-9a-f]*'),
  UNIQUE (user_id, repository_id),
  UNIQUE (user_id, fs_identity)
) STRICT;

CREATE TABLE local_git_operations (
  user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  old_head TEXT,
  intended_head TEXT NOT NULL,
  result TEXT NOT NULL CHECK (json_valid(result)),
  state TEXT NOT NULL CHECK (state IN ('prepared','confirmed','failed')),
  PRIMARY KEY (user_id,request_id)
) STRICT;

CREATE TABLE local_git_selections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  root TEXT NOT NULL,
  fs_identity TEXT NOT NULL,
  label TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE management_audit (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
, object_type TEXT, object_id TEXT, object_version INTEGER);

CREATE TABLE management_claims (
  session_hash TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE management_flow_admission (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);

CREATE TABLE management_flows (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','ready','complete','cancelled','expired','failed')),
  context TEXT NOT NULL CHECK (json_valid(context)),
  credential_ref TEXT,
  expires_at INTEGER NOT NULL,
  next_poll INTEGER NOT NULL,
  interval_ms INTEGER NOT NULL
);

CREATE TABLE management_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  provider TEXT NOT NULL CHECK (provider = 'github'),
  host TEXT NOT NULL,
  subject TEXT NOT NULL,
  registration_id TEXT NOT NULL
);

CREATE TABLE management_pair_attempts (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);

CREATE TABLE management_pairing (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE management_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  version INTEGER NOT NULL,
  repository_enabled INTEGER NOT NULL CHECK (repository_enabled IN (0,1))
, team_runs TEXT NOT NULL DEFAULT 'all'
  CHECK (team_runs IN ('off', 'factory_managed', 'all')), visual_evidence_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (visual_evidence_enabled IN (0, 1)), factory_managed_max_concurrent INTEGER NOT NULL DEFAULT 2
  CHECK (factory_managed_max_concurrent BETWEEN 1 AND 8));

CREATE TABLE mcp_server_secrets (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  vault_ref TEXT NOT NULL,
  confirmed_target TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, name)
);

CREATE TABLE "mcp_server_versions" (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  transport TEXT NOT NULL CHECK (transport IN ('local', 'http', 'sse')),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 600000),
  target TEXT NOT NULL,
  declared_tools_json TEXT NOT NULL CHECK (json_valid(declared_tools_json)),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, version)
);

CREATE TABLE "mcp_servers" (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin = 'owner'),
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  owner_plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE
);

CREATE TABLE mcp_tool_listings (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  listed_version INTEGER NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('listed', 'runner')),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  listed_at INTEGER NOT NULL,
  accepted_at INTEGER,
  FOREIGN KEY (server_id, listed_version) REFERENCES mcp_server_versions(server_id, version) ON DELETE CASCADE
);

CREATE TABLE oauth_intents (
  state_hash TEXT PRIMARY KEY NOT NULL,
  session_hash TEXT NOT NULL REFERENCES portal_sessions(session_hash) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure-devops')),
  host_id TEXT NOT NULL,
  registration_binding TEXT NOT NULL,
  intent_json TEXT NOT NULL CHECK (json_valid(intent_json)),
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE plugin_files (
  plugin_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('100644', '100755')),
  encoding TEXT NOT NULL CHECK (encoding IN ('text', 'base64')),
  content BLOB NOT NULL,
  part_kind TEXT NOT NULL CHECK (part_kind IN ('agent', 'skill', 'mcp_server', 'instructions', 'doc', 'script', 'manifest', 'unsupported')),
  PRIMARY KEY (plugin_id, version, path),
  FOREIGN KEY (plugin_id, version) REFERENCES plugin_versions(plugin_id, version) ON DELETE CASCADE
) STRICT;

CREATE TABLE plugin_versions (
  plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  tree_hash TEXT NOT NULL CHECK (length(tree_hash) = 64),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('authored', 'archive')),
  source_archive_sha256 TEXT CHECK (source_archive_sha256 IS NULL OR length(source_archive_sha256) = 64),
  description TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  parts_json TEXT NOT NULL CHECK (json_valid(parts_json)),
  author TEXT NOT NULL CHECK (author IN ('owner')),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version)
) STRICT;

CREATE TABLE plugins (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  description TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('authored', 'archive')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE portal_sessions (
  session_hash TEXT PRIMARY KEY NOT NULL,
  csrf_token TEXT NOT NULL,
  user_id TEXT REFERENCES users(id),
  identity_id TEXT,
  host_id TEXT,
  registration_binding TEXT,
  expires_at INTEGER NOT NULL,
  CHECK ((user_id IS NULL) = (identity_id IS NULL)),
  CHECK ((user_id IS NULL) = (host_id IS NULL)),
  CHECK ((user_id IS NULL) = (registration_binding IS NULL)),
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id)
);

CREATE TABLE repo_connections (
  id TEXT NOT NULL PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  identity_id TEXT NOT NULL,
  connected_at INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  removal_requested_at INTEGER,
  retired_at INTEGER CHECK (retired_at IS NULL OR removal_requested_at IS NULL),
  FOREIGN KEY (identity_id, user_id) REFERENCES identities(id, user_id),
  UNIQUE (id, repo_id, user_id, identity_id)
);

CREATE TABLE repo_connector_bindings (
  connection_id TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  user_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL,
  native_repository_id TEXT NOT NULL CHECK (length(native_repository_id) > 0),
  grant_id TEXT NOT NULL,
  registration_fingerprint TEXT NOT NULL CHECK (length(registration_fingerprint) = 64),
  principal_id TEXT NOT NULL CHECK (length(principal_id) > 0),
  principal_fingerprint TEXT NOT NULL CHECK (length(principal_fingerprint) = 64),
  project_id TEXT CHECK (project_id IS NULL OR length(project_id) > 0),
  area_path TEXT CHECK (area_path IS NULL OR length(area_path) > 0),
  default_work_item_type TEXT CHECK (default_work_item_type IS NULL OR length(default_work_item_type) > 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, connection_generation),
  FOREIGN KEY (connection_id, repo_id, user_id, identity_id)
    REFERENCES repo_connections(id, repo_id, user_id, identity_id),
  FOREIGN KEY (profile_id, user_id, profile_generation)
    REFERENCES connector_profiles(id, user_id, generation),
  FOREIGN KEY (grant_id, user_id) REFERENCES identity_grant_bindings(grant_id, user_id)
) STRICT;

CREATE TABLE repo_snapshots (
  connection_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('work_items', 'pull_requests')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, kind),
  FOREIGN KEY (connection_id, repo_id, user_id, identity_id)
    REFERENCES repo_connections(id, repo_id, user_id, identity_id)
);

CREATE TABLE "repositories" (
  id TEXT NOT NULL PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'azure_devops', 'local_git')),
  canonical_host TEXT NOT NULL,
  provider_scope TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  UNIQUE (provider, canonical_host, provider_scope, provider_repo_id)
);

CREATE TABLE repository_issue_updates (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  work_item_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  result_json TEXT CHECK (result_json IS NULL OR length(result_json) BETWEEN 1 AND 20000),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (requester_id, request_id),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL AND result_json IS NOT NULL))
) STRICT;

CREATE TABLE repository_rows (
  connection_id TEXT NOT NULL,
  source TEXT NOT NULL,
  view_state TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (connection_id, source, view_state, ordinal),
  FOREIGN KEY (connection_id,source) REFERENCES repository_sources(connection_id,source) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE repository_sources (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  source TEXT NOT NULL CHECK (source IN ('work_items','pull_requests')),
  generation INTEGER NOT NULL,
  revision TEXT,
  fetched_at INTEGER,
  failed INTEGER NOT NULL CHECK (failed IN (0,1)),
  CHECK ((revision IS NULL) = (fetched_at IS NULL)),
  PRIMARY KEY (connection_id, source)
);

CREATE TABLE repository_sync (
  id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','completed','partial','failed')),
  problem_code TEXT,
  sources TEXT CHECK (sources IS NULL OR json_valid(sources)),
  created_at INTEGER NOT NULL
, provision_artifact_branch INTEGER NOT NULL DEFAULT 0
  CHECK (provision_artifact_branch IN (0, 1)));

CREATE TABLE run_activity (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('state', 'effect', 'turn_started', 'turn_ended', 'tool', 'note')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE TABLE "run_activity_events" (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  session_row_id TEXT,
  runtime_source TEXT NOT NULL CHECK (runtime_source IN (
    'factory_managed', 'github_managed', 'engine'
  )),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 256),
  source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 256),
  parent_event_id TEXT CHECK (parent_event_id IS NULL OR length(parent_event_id) <= 256),
  sdk_type TEXT NOT NULL CHECK (length(sdk_type) BETWEEN 1 AND 128),
  category TEXT NOT NULL CHECK (category IN (
    'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
    'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other'
  )),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
  status TEXT NOT NULL CHECK (status IN (
    'running', 'succeeded', 'failed', 'denied', 'cancelled', 'info'
  )),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) <= 16384),
  occurred_at INTEGER NOT NULL
) STRICT;

CREATE TABLE run_conflict_attempts (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  trigger TEXT NOT NULL CHECK (trigger IN ('automatic', 'owner')),
  guidance TEXT CHECK (guidance IS NULL OR length(guidance) BETWEEN 1 AND 4000),
  merger_model TEXT NOT NULL CHECK (length(merger_model) BETWEEN 1 AND 128),
  observed_model TEXT CHECK (observed_model IS NULL OR length(observed_model) BETWEEN 1 AND 128),
  expected_base_sha TEXT CHECK (expected_base_sha IS NULL OR length(expected_base_sha) BETWEEN 1 AND 200),
  expected_head_sha TEXT NOT NULL CHECK (length(expected_head_sha) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('requested', 'running', 'completed')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('resolved', 'failed')),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  problem_note TEXT CHECK (problem_note IS NULL OR length(problem_note) <= 4000),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, attempt),
  CHECK ((state = 'completed') = (outcome IS NOT NULL)),
  CHECK ((outcome = 'failed') OR (problem_code IS NULL AND problem_note IS NULL))
) STRICT;

CREATE TABLE run_conflict_stages (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('skipped', 'running', 'resolved', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
  expected_base_sha TEXT CHECK (expected_base_sha IS NULL OR length(expected_base_sha) BETWEEN 1 AND 200),
  expected_head_sha TEXT NOT NULL CHECK (length(expected_head_sha) BETWEEN 1 AND 200),
  started_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL CHECK (deadline_at >= started_at),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  manual_recheck INTEGER NOT NULL DEFAULT 0 CHECK (manual_recheck IN (0, 1)),
  updated_at INTEGER NOT NULL, test_merge_base_sha TEXT
CHECK (test_merge_base_sha IS NULL OR length(test_merge_base_sha) BETWEEN 1 AND 200), test_merge_sha TEXT
CHECK (test_merge_sha IS NULL OR length(test_merge_sha) BETWEEN 1 AND 200),
  CHECK (attempts <= max_attempts),
  CHECK ((outcome = 'failed') = (problem_code IS NOT NULL))
) STRICT;

CREATE TABLE run_cost_checkpoints (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('planning', 'implementation', 'review', 'merge_conflict_solving')),
  run_session_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('tasks_api', 'sdk')),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 200),
  ai_credits REAL CHECK (ai_credits IS NULL OR ai_credits >= 0),
  premium_requests REAL CHECK (premium_requests IS NULL OR premium_requests >= 0),
  source_ai_credits REAL CHECK (source_ai_credits IS NULL OR source_ai_credits >= 0),
  source_premium_requests REAL CHECK (source_premium_requests IS NULL OR source_premium_requests >= 0),
  observation_marker INTEGER NOT NULL CHECK (observation_marker >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, stage, run_session_id, source, source_id),
  FOREIGN KEY (run_id, run_session_id) REFERENCES run_sessions(run_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE "run_defaults" (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id),
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('github_managed', 'factory_managed')),
  planner_model TEXT CHECK (planner_model IS NULL OR length(planner_model) BETWEEN 1 AND 128),
  implementer_model TEXT CHECK (implementer_model IS NULL OR length(implementer_model) BETWEEN 1 AND 128),
  reviewer_model TEXT CHECK (reviewer_model IS NULL OR length(reviewer_model) BETWEEN 1 AND 128),
  updated_at INTEGER NOT NULL,
  merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128)
) STRICT;

CREATE TABLE "run_effects" (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('create_session', 'resume_session', 'create_issue', 'link_sub_issue',
    'add_dependency', 'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
    'request_copilot_review', 'mark_ready', 'merge_pull', 'push_branch', 'create_pull', 'update_pull_body')),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  reserved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, kind, subject),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL))
) STRICT;

CREATE TABLE run_local_history (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (path GLOB 'history/' || run_id || '/*'),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 524288 AND json_valid(CAST(bytes AS TEXT))),
  PRIMARY KEY (run_id,path)
) STRICT;

CREATE TABLE run_local_turns (
  session_row_id TEXT NOT NULL PRIMARY KEY REFERENCES run_sessions(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  pass_kind TEXT NOT NULL CHECK (pass_kind IN ('planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
    'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence')),
  base_sha TEXT NOT NULL CHECK (length(base_sha) BETWEEN 40 AND 64),
  result_sha TEXT CHECK (result_sha IS NULL OR length(result_sha) BETWEEN 40 AND 64),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'aborted', 'timed_out')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) BETWEEN 1 AND 80),
  error_note TEXT CHECK (error_note IS NULL OR length(error_note) <= 2000),
  started_at INTEGER,
  ended_at INTEGER,
  heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, failure_category TEXT
  CHECK (failure_category IS NULL OR failure_category IN (
    'startup', 'auth', 'timeout', 'stalled', 'process_exit',
    'tool_error', 'permission_denied', 'validation', 'interrupted', 'unknown'
  )), error_detail TEXT
  CHECK (error_detail IS NULL OR length(error_detail) <= 2000), exit_code INTEGER, exit_signal TEXT
  CHECK (exit_signal IS NULL OR length(exit_signal) <= 32), retry_count INTEGER NOT NULL DEFAULT 0
  CHECK (retry_count >= 0), tool_call_count INTEGER NOT NULL DEFAULT 0
  CHECK (tool_call_count >= 0), failed_tool_count INTEGER NOT NULL DEFAULT 0
  CHECK (failed_tool_count >= 0), prompt_summary TEXT
  CHECK (prompt_summary IS NULL OR length(prompt_summary) <= 500), last_output_excerpt TEXT
  CHECK (last_output_excerpt IS NULL OR length(last_output_excerpt) <= 1000), status_history_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(status_history_json) AND length(status_history_json) <= 16000), agent_package TEXT
  CHECK (agent_package IS NULL OR length(agent_package) BETWEEN 1 AND 64), agent_name TEXT
  CHECK (agent_name IS NULL OR length(agent_name) BETWEEN 1 AND 64), agent_skills_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(agent_skills_json) AND length(agent_skills_json) <= 4096), agent_scripts_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(agent_scripts_json) AND length(agent_scripts_json) <= 4096)) STRICT;

CREATE TABLE "run_pieces" (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT NOT NULL CHECK (length(piece_id) BETWEEN 1 AND 32),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 6),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 2000),
  acceptance_checks TEXT NOT NULL CHECK (json_valid(acceptance_checks)),
  depends_on TEXT NOT NULL CHECK (json_valid(depends_on)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising',
    'ready', 'merged', 'closed', 'failed', 'needs_recovery', 'skipped')),
  blocker TEXT CHECK (blocker IS NULL OR blocker IN ('implementer_failed', 'agent_waiting', 'reviewer_failed',
    'effect_uncertain', 'prerequisite_closed', 'workflow_approval', 'deployment_approval')),
  issue_number INTEGER CHECK (issue_number IS NULL OR issue_number > 0),
  issue_id TEXT,
  issue_url TEXT,
  pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0),
  pr_url TEXT,
  head_sha TEXT,
  head_ref TEXT,
  rounds_used INTEGER NOT NULL DEFAULT 0 CHECK (rounds_used BETWEEN 0 AND 2),
  open_findings INTEGER CHECK (open_findings IS NULL OR open_findings >= 0),
  checks TEXT CHECK (checks IS NULL OR checks IN ('awaiting_approval', 'none', 'pending', 'passed', 'failed')),
  checks_passed INTEGER CHECK (checks_passed IS NULL OR checks_passed >= 0),
  checks_total INTEGER CHECK (checks_total IS NULL OR checks_total >= 0),
  checks_wait_started_at INTEGER,
  assigned_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  closed_prs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(closed_prs) AND json_type(closed_prs) = 'array'),
  retry_guidance TEXT CHECK (retry_guidance IS NULL OR length(retry_guidance) BETWEEN 1 AND 4000),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, piece_id),
  UNIQUE (run_id, ordinal),
  CHECK ((issue_number IS NULL) = (issue_id IS NULL)),
  CHECK ((pr_number IS NULL) = (head_sha IS NULL)),
  CHECK ((checks_passed IS NULL) = (checks_total IS NULL))
) STRICT;

CREATE TABLE run_plan_revisions (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 3),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json) AND length(plan_json) <= 40000),
  head_sha TEXT,
  outside_files INTEGER CHECK (outside_files IS NULL OR outside_files >= 0),
  decision TEXT CHECK (decision IS NULL OR decision IN ('approve', 'request_changes', 'reject')),
  feedback TEXT CHECK (feedback IS NULL OR length(feedback) BETWEEN 1 AND 4000),
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, revision),
  CHECK ((head_sha IS NULL) = (outside_files IS NULL)),
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK (feedback IS NULL OR decision = 'request_changes')
) STRICT;

CREATE TABLE "run_requests" (
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('start', 'plan_decision', 'action', 'stop', 'takeover')),
  fingerprint TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, request_id)
) STRICT;

CREATE TABLE run_review_rounds (
  run_id TEXT NOT NULL,
  piece_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  head_sha TEXT NOT NULL,
  reviewer_session TEXT NOT NULL REFERENCES run_sessions(id),
  state TEXT NOT NULL CHECK (state IN ('reviewing', 'posted', 'followed_up', 'concluded', 'discarded', 'failed')),
  counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1)),
  verdict_json TEXT CHECK (verdict_json IS NULL OR (json_valid(verdict_json) AND length(verdict_json) <= 40000)),
  comment_id TEXT,
  follow_up_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, api_review_status TEXT
  CHECK (api_review_status IS NULL OR api_review_status IN ('pending', 'completed', 'skipped')), api_review_head_sha TEXT, api_review_provider_ref TEXT, api_review_requested_at INTEGER, api_review_completed_at INTEGER, api_review_reason TEXT
  CHECK (api_review_reason IS NULL OR length(api_review_reason) BETWEEN 1 AND 80), api_review_finding_count INTEGER
  CHECK (api_review_finding_count IS NULL OR api_review_finding_count >= 0),
  PRIMARY KEY (run_id, piece_id, attempt),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE "run_sessions" (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  piece_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer', 'resolver')),
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 128),
  reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(reasoning_effort) BETWEEN 1 AND 32),
  session_id TEXT,
  session_url TEXT,
  head_sha TEXT,
  pending_turn_id TEXT,
  provider_state TEXT CHECK (provider_state IS NULL OR provider_state IN ('queued', 'in_progress', 'completed',
    'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled')),
  observed_at INTEGER,
  read_marker INTEGER,
  turn_ended_at INTEGER,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  usage_source TEXT CHECK (usage_source IS NULL OR usage_source IN ('tasks_api', 'sdk')),
  ai_credits REAL CHECK (ai_credits IS NULL OR ai_credits >= 0),
  premium_requests REAL CHECK (premium_requests IS NULL OR premium_requests >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  model_source TEXT CHECK (model_source IS NULL OR model_source IN ('configured', 'provider')),
  FOREIGN KEY (run_id, piece_id) REFERENCES run_pieces(run_id, piece_id),
  CHECK ((role IN ('planner', 'resolver')) = (piece_id IS NULL)),
  CHECK ((usage_source IS NULL) = (ai_credits IS NULL AND premium_requests IS NULL))
) STRICT;

CREATE TABLE run_takeover_intents (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  requester_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  expected_epoch INTEGER NOT NULL CHECK (expected_epoch >= 1),
  target_epoch INTEGER NOT NULL CHECK (target_epoch = expected_epoch + 1),
  expected_blob_sha TEXT CHECK (expected_blob_sha IS NULL OR (length(expected_blob_sha) BETWEEN 40 AND 64 AND expected_blob_sha NOT GLOB '*[^0-9a-f]*')),
  target_blob_sha TEXT NOT NULL CHECK (length(target_blob_sha) BETWEEN 40 AND 64 AND target_blob_sha NOT GLOB '*[^0-9a-f]*'),
  copilot_account_id TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  intent TEXT NOT NULL CHECK (intent IN ('resume', 'stop')),
  clear_guidance INTEGER NOT NULL CHECK (clear_guidance IN (0, 1)),
  factory_managed_transfer INTEGER NOT NULL CHECK (factory_managed_transfer IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE run_workspaces (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  branch_name TEXT NOT NULL CHECK (length(branch_name) BETWEEN 1 AND 200),
  workspace_path TEXT NOT NULL CHECK (length(workspace_path) BETWEEN 1 AND 256),
  base_sha TEXT CHECK (base_sha IS NULL OR length(base_sha) BETWEEN 40 AND 64),
  head_sha TEXT CHECK (head_sha IS NULL OR length(head_sha) BETWEEN 40 AND 64),
  pushed_sha TEXT CHECK (pushed_sha IS NULL OR length(pushed_sha) BETWEEN 40 AND 64),
  state TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'busy', 'retained', 'cleaned')),
  retain_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE "runs" (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  identity_id TEXT NOT NULL REFERENCES identities(id),
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  copilot_account_id TEXT NOT NULL,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  provider_repo_id TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  requester_login TEXT NOT NULL,
  requester_github_id TEXT NOT NULL,
  work_item_key TEXT NOT NULL,
  parent_issue_number INTEGER NOT NULL CHECK (parent_issue_number > 0),
  title TEXT NOT NULL CHECK (length(title) <= 1024),
  issue_url TEXT NOT NULL,
  work_mode TEXT NOT NULL CHECK (work_mode IN ('github_managed', 'factory_managed')),
  planner_model TEXT NOT NULL CHECK (length(planner_model) BETWEEN 1 AND 128),
  planner_effort TEXT CHECK (planner_effort IS NULL OR length(planner_effort) BETWEEN 1 AND 32),
  implementer_model TEXT NOT NULL CHECK (length(implementer_model) BETWEEN 1 AND 128),
  implementer_effort TEXT CHECK (implementer_effort IS NULL OR length(implementer_effort) BETWEEN 1 AND 32),
  reviewer_model TEXT NOT NULL CHECK (length(reviewer_model) BETWEEN 1 AND 128),
  reviewer_effort TEXT CHECK (reviewer_effort IS NULL OR length(reviewer_effort) BETWEEN 1 AND 32),
  reviewer_same_family INTEGER NOT NULL CHECK (reviewer_same_family IN (0, 1)),
  conflict_max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (conflict_max_attempts > 0),
  conflict_stage_ms INTEGER NOT NULL DEFAULT 1800000 CHECK (conflict_stage_ms > 0),
  state TEXT NOT NULL CHECK (state IN ('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge',
    'resolving_conflicts', 'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping',
    'rejected', 'stopped', 'failed')),
  resume_state TEXT CHECK (resume_state IS NULL OR resume_state IN ('planning', 'awaiting_approval', 'filing',
    'working', 'waiting_for_merge', 'resolving_conflicts', 'ready_for_review', 'stopping')),
  attention_code TEXT CHECK (attention_code IS NULL OR length(attention_code) BETWEEN 1 AND 80),
  attention_note TEXT CHECK (attention_note IS NULL OR length(attention_note) <= 4000),
  pending_feedback TEXT CHECK (pending_feedback IS NULL OR length(pending_feedback) BETWEEN 1 AND 4000),
  plan_correction_used INTEGER NOT NULL DEFAULT 0 CHECK (plan_correction_used IN (0, 1)),
  pull_number INTEGER CHECK (pull_number IS NULL OR pull_number > 0),
  pull_url TEXT,
  pull_head_sha TEXT,
  next_poll_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pull_draft INTEGER CHECK (pull_draft IS NULL OR pull_draft IN (0, 1)),
  custom_instructions TEXT CHECK (custom_instructions IS NULL OR
    (instr(custom_instructions, char(0)) = 0 AND length(custom_instructions) BETWEEN 1 AND 4000)),
  merger_model TEXT CHECK (merger_model IS NULL OR length(merger_model) BETWEEN 1 AND 128),
  sync_mode TEXT NOT NULL DEFAULT 'owned' CHECK (sync_mode IN ('owned', 'mirrored')),
  owner_device_id TEXT CHECK (owner_device_id IS NULL OR length(owner_device_id) BETWEEN 1 AND 128),
  owner_device_name TEXT CHECK (owner_device_name IS NULL OR length(owner_device_name) BETWEEN 1 AND 64),
  ownership_epoch INTEGER NOT NULL DEFAULT 1 CHECK (ownership_epoch >= 1),
  snapshot_version INTEGER NOT NULL DEFAULT 1 CHECK (snapshot_version >= 1),
  synced_snapshot_version INTEGER NOT NULL DEFAULT 0 CHECK (synced_snapshot_version >= 0),
  legacy_free_text_redacted INTEGER NOT NULL DEFAULT 0 CHECK (legacy_free_text_redacted IN (0, 1)),
  remote_blob_sha TEXT CHECK (remote_blob_sha IS NULL OR
    (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*')),
  merger_effort TEXT CHECK (merger_effort IS NULL OR length(merger_effort) BETWEEN 1 AND 32),
  activity_finalized_at INTEGER,
  CHECK ((pull_number IS NULL) = (pull_url IS NULL) AND (pull_number IS NULL) = (pull_head_sha IS NULL))
) STRICT;

CREATE TABLE skill_files (
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  encoding TEXT NOT NULL CHECK (encoding IN ('text', 'base64')),
  content BLOB NOT NULL,
  PRIMARY KEY (skill_id, version, path),
  FOREIGN KEY (skill_id, version) REFERENCES skill_versions(skill_id, version) ON DELETE CASCADE
);

CREATE TABLE skill_versions (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  description TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_id, version)
);

CREATE TABLE skills (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE synced_artifact_blobs (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  repository_path TEXT NOT NULL CHECK (
    (
      repository_path GLOB 'work-items/*.json'
      AND length(repository_path) BETWEEN 17 AND 32
      AND substr(repository_path, 12, 1) BETWEEN '1' AND '9'
      AND substr(repository_path, 12, length(repository_path) - 16) NOT GLOB '*[^0-9]*'
    )
    OR
    (
      repository_path GLOB 'runs/*.json'
      AND length(repository_path) BETWEEN 11 AND 138
      AND substr(repository_path, 6, 1) GLOB '[A-Za-z0-9]'
      AND substr(repository_path, 6, length(repository_path) - 10) NOT GLOB '*[^A-Za-z0-9_-]*'
    )
  ),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  commit_sha TEXT NOT NULL CHECK (length(commit_sha) BETWEEN 40 AND 64 AND commit_sha NOT GLOB '*[^0-9a-f]*'),
  synced_at INTEGER NOT NULL CHECK (synced_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, repository_path)
) STRICT;

CREATE TABLE users (
  id TEXT NOT NULL PRIMARY KEY
);

CREATE TABLE work_item_metadata (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  work_item_key TEXT NOT NULL CHECK (
    length(work_item_key) BETWEEN 1 AND 16
    AND substr(work_item_key, 1, 1) BETWEEN '1' AND '9'
    AND work_item_key NOT GLOB '*[^0-9]*'
  ),
  user_id TEXT NOT NULL REFERENCES users(id),
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  created_in_factory INTEGER NOT NULL CHECK (created_in_factory IN (0, 1)),
  origin TEXT NOT NULL CHECK (origin IN ('composer', 'draft', 'run_piece', 'backfill')),
  issue_url TEXT NOT NULL CHECK (
    length(issue_url) BETWEEN 9 AND 4096
    AND substr(issue_url, 1, 8) = 'https://'
    AND instr(issue_url, char(0)) = 0
    AND instr(issue_url, ' ') = 0
  ),
  title TEXT NOT NULL CHECK (length(title) <= 1024 AND instr(title, char(0)) = 0),
  created_by_device_id TEXT CHECK (created_by_device_id IS NULL OR length(created_by_device_id) BETWEEN 1 AND 128),
  created_by_device_name TEXT CHECK (created_by_device_name IS NULL OR length(created_by_device_name) BETWEEN 1 AND 64),
  draft_meta_json TEXT CHECK (draft_meta_json IS NULL OR (length(draft_meta_json) <= 1024 AND json_valid(draft_meta_json))),
  attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (length(attachments_json) <= 65536 AND json_valid(attachments_json)),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  remote_blob_sha TEXT CHECK (
    remote_blob_sha IS NULL OR (length(remote_blob_sha) BETWEEN 40 AND 64 AND remote_blob_sha NOT GLOB '*[^0-9a-f]*')
  ),
  PRIMARY KEY (connection_id, work_item_key)
) STRICT;

INSERT INTO users (id) VALUES ('owner');
INSERT INTO identities (id, user_id, provider, issuer, subject, display_name, login) VALUES
  ('identity-portal', 'owner', 'github', 'portal:github.com', '42', 'Casey Owner', 'casey'),
  ('identity-repo', 'owner', 'github', 'github.com', '42', 'Casey Owner', 'casey');
INSERT INTO delegated_grants (id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref) VALUES
  ('grant-portal', 'owner', 'identity-portal', 'github.com', 'portal', 'binding', 'vault-portal'),
  ('grant-repo', 'owner', 'identity-repo', 'github.com', 'repository', 'binding', 'vault-repo'),
  ('grant-copilot', 'owner', 'identity-repo', 'github.com', 'copilot', 'binding', 'vault-copilot');
INSERT INTO copilot_defaults (user_id, account_id) VALUES ('owner', 'grant-copilot');
INSERT INTO portal_sessions (session_hash, csrf_token, user_id, identity_id, host_id, registration_binding, expires_at) VALUES
  ('session-hash', 'csrf', 'owner', 'identity-portal', 'github.com', 'binding', 1790009999000);
INSERT INTO oauth_intents (state_hash, session_hash, provider, host_id, registration_binding, intent_json, verifier, expires_at) VALUES
  ('state-hash', 'session-hash', 'github', 'github.com', 'binding', '{"intent":"sign_in","target":null,"connection":null}', 'verifier', 1790009999000);
INSERT INTO identity_grant_bindings (grant_id, user_id, identity_id, purpose, registration_fingerprint, principal_id, principal_fingerprint, created_at) VALUES
  ('grant-repo', 'owner', 'identity-repo', 'repository', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '42',
   'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1790000000000);
INSERT INTO identity_retired_credentials (credential_ref) VALUES ('vault-retired');

INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url, name) VALUES
  ('repo-1', 'github', 'github.com', 'example', '1001', 'https://github.com/example/widgets', 'example/widgets'),
  ('repo-2', 'local_git', 'local', 'owner', 'local-1', 'local:widgets', 'widgets');
INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at, generation, removal_requested_at, retired_at) VALUES
  ('connection-old', 'repo-1', 'owner', 'identity-repo', 1789000000000, 1, NULL, 1789900000000),
  ('connection-1', 'repo-1', 'owner', 'identity-repo', 1790000000000, 2, NULL, NULL),
  ('connection-2', 'repo-2', 'owner', 'identity-repo', 1790000000000, 1, 1790000001000, NULL);
INSERT INTO connection_access (connection_id, repo_id, user_id, identity_id, grant_id, generation, access_verified_at) VALUES
  ('connection-1', 'repo-1', 'owner', 'identity-repo', 'grant-repo', 2, 1790000000000);
INSERT INTO repo_snapshots (connection_id, repo_id, user_id, identity_id, kind, payload_json, fetched_at) VALUES
  ('connection-1', 'repo-1', 'owner', 'identity-repo', 'work_items', '[]', 1790000000000);
INSERT INTO repository_sources (connection_id, source, generation, revision, fetched_at, failed) VALUES
  ('connection-1', 'work_items', 2, 'revision-1', 1790000000000, 0),
  ('connection-1', 'pull_requests', 2, NULL, NULL, 1);
INSERT INTO repository_rows (connection_id, source, view_state, ordinal, payload) VALUES
  ('connection-1', 'work_items', 'open', 0, '{"key":"7","title":"Stream imports"}'),
  ('connection-1', 'work_items', 'open', 1, '{"key":"8","title":"Page results"}');
INSERT INTO repository_sync (id, connection_id, user_id, generation, state, problem_code, sources, created_at, provision_artifact_branch) VALUES
  ('sync-1', 'connection-1', 'owner', 2, 'completed', NULL, '[{"name":"work_items","state":"updated"},{"name":"pull_requests","state":"unchanged"}]', 1790000000000, 1),
  ('sync-2', 'connection-1', 'owner', 2, 'queued', NULL, NULL, 1790000001000, 0);

INSERT INTO connector_profiles (id, user_id, generation, kind, label, hostname, client_id, created_at) VALUES
  ('profile-1', 'owner', 1, 'github', 'GitHub', 'github.com', 'client', 1790000000000);
INSERT INTO repo_connector_bindings (connection_id, connection_generation, user_id, repo_id, identity_id, profile_id, profile_generation,
  native_repository_id, grant_id, registration_fingerprint, principal_id, principal_fingerprint, created_at) VALUES
  ('connection-1', 2, 'owner', 'repo-1', 'identity-repo', 'profile-1', 1, '1001', 'grant-repo',
   'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '42',
   'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1790000000000);
INSERT INTO identity_linked_flows (id, user_id, session_hash, profile_id, profile_generation, purpose, host_id, registration_binding,
  intent_json, state, grant_id, reason_code, expires_at, next_poll, interval_ms, created_at) VALUES
  ('linked-1', 'owner', 'session-hash', 'profile-1', 1, 'repository', 'github.com',
   'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '{"intent":"connect","target":null,"connection":null}',
   'failed', NULL, 'EXPIRED', 1790000900000, 1790000005000, 5000, 1790000000000);
INSERT INTO local_git_selections (id, user_id, root, fs_identity, label, expires_at) VALUES
  ('selection-1', 'owner', '/repos/other', 'fs-2', 'other', 1790000600000);
INSERT INTO local_git_bindings (connection_id, user_id, generation, repository_id, root, git_dir, fs_identity, bare, target_branch, artifact_branch, head) VALUES
  ('connection-2', 'owner', 1, 'local-1', '/repos/widgets', '/repos/widgets/.git', 'fs-1', 0, 'main', 'software-factory-artifacts-casey',
   '1111111111111111111111111111111111111111');
INSERT INTO local_git_operations (user_id, request_id, repository_id, generation, fingerprint, old_head, intended_head, result, state) VALUES
  ('owner', 'local-request-1', 'local-1', 1, 'fingerprint', '1111111111111111111111111111111111111111',
   '2222222222222222222222222222222222222222', '{"value":{"key":"1"},"refs":[]}', 'confirmed');

INSERT INTO management_owner (singleton, provider, host, subject, registration_id) VALUES (1, 'github', 'github.com', '42', 'binding');
INSERT INTO management_pairing (singleton, digest, expires_at) VALUES (1, 'digest', 1790000600000);
INSERT INTO management_claims (session_hash, expires_at) VALUES ('claim-hash', 1790000600000);
INSERT INTO management_pair_attempts (singleton, window, attempts) VALUES (1, 29833333, 1);
INSERT INTO management_flow_admission (singleton, window, attempts) VALUES (1, 29833333, 2);
INSERT INTO management_flows (id, session_hash, state, context, credential_ref, expires_at, next_poll, interval_ms) VALUES
  ('flow-1', 'session-hash', 'pending',
   '{"host":"github.com","binding":"binding","intent":{"intent":"connect","target":null,"connection":null},"purpose":"repository","requesterId":"owner"}',
   'vault-flow', 1790000900000, 1790000005000, 5000);
INSERT INTO management_settings (singleton, version, repository_enabled, team_runs, visual_evidence_enabled, factory_managed_max_concurrent) VALUES
  (1, 3, 1, 'all', 1, 2);
INSERT INTO management_audit (id, actor, action, occurred_at, object_type, object_id, object_version) VALUES
  (1, 'owner', 'settings.updated', 1790000000000, 'settings', 'factory', 3);
INSERT INTO factory_instance (singleton, instance_id, device_label, created_at, updated_at) VALUES
  (1, 'instance-1', 'Desk', 1790000000000, 1790000000000);

INSERT INTO artifact_branches (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state, root_commit_sha,
  last_factory_commit_sha, observed_head_sha, last_verified_at, created_at, updated_at, last_hydrated_commit_sha) VALUES
  ('connection-1', 'owner', 'github.com', 'casey', 'software-factory-artifacts-casey', 2, 'ready',
   '3333333333333333333333333333333333333333', '4444444444444444444444444444444444444444', '4444444444444444444444444444444444444444',
   1790000000000, 1790000000000, 1790000000000, '4444444444444444444444444444444444444444');
INSERT INTO artifact_ownership_holds (connection_id, repository_path) VALUES ('connection-1', 'runs/run-disputed.json');
INSERT INTO artifact_effects (id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path, display_name,
  mime_type, size_bytes, content_digest, host, reference_url, blob_sha, commit_sha, attempts, state, evidence_kind, evidence_path, evidence_blob_sha,
  evidence_commit_sha, evidence_observed_at, reserved_at, updated_at) VALUES
  ('artifact-effect-1', 'owner', 'connection-1', 'batch-1', 'attachments', 'put_artifact', 'request-1', 'software-factory-artifacts-casey',
   'attachments/shot.png', 'shot.png', 'image/png', 12, 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'github.com',
   'https://github.com/example/widgets/blob/main/shot.png', '5555555555555555555555555555555555555555', '4444444444444444444444444444444444444444',
   1, 'confirmed', 'path_confirmed', 'attachments/shot.png', '5555555555555555555555555555555555555555', '4444444444444444444444444444444444444444',
   1790000000000, 1790000000000, 1790000000000);
INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at) VALUES
  ('owner', 'connection-1', 'batch-1', 'published', 'https://github.com/example/widgets/issues/7', 1790000000000, 1790000000000);
INSERT INTO work_item_metadata (connection_id, work_item_key, user_id, repo_id, created_in_factory, origin, issue_url, title, created_by_device_id,
  created_by_device_name, draft_meta_json, attachments_json, created_at, updated_at, remote_blob_sha) VALUES
  ('connection-1', '7', 'owner', 'repo-1', 1, 'draft', 'https://github.com/example/widgets/issues/7', 'Stream imports', 'instance-1', 'Desk',
   '{"enhancedWithCopilot":true,"visualEvidenceIncluded":false}',
   '[{"repositoryPath":"attachments/shot.png","commitSha":"4444444444444444444444444444444444444444","mimeType":"image/png","displayName":"shot.png"}]',
   1790000000000, 1790000000000, '6666666666666666666666666666666666666666'),
  ('connection-1', '8', 'owner', 'repo-1', 0, 'backfill', 'https://github.com/example/widgets/issues/8', 'Page results', NULL, NULL, NULL, '[]',
   1790000000000, 1790000000000, NULL);
INSERT INTO synced_artifact_blobs (connection_id, repository_path, blob_sha, commit_sha, synced_at) VALUES
  ('connection-1', 'work-items/7.json', '6666666666666666666666666666666666666666', '4444444444444444444444444444444444444444', 1790000000000);
INSERT INTO artifact_metadata_outbox (connection_id, entity_kind, entity_key, user_id, repository_path, target_version, attempts, next_attempt_at, updated_at) VALUES
  ('connection-1', 'run', 'run-1', 'owner', 'runs/run-1.json', 4, 0, 1790000000000, 1790000000000);

INSERT INTO repository_issue_updates (id, requester_id, connection_id, work_item_key, request_id, request_hash, connection_generation, state,
  provider_ref, result_json, created_at, updated_at) VALUES
  ('issue-update-1', 'owner', 'connection-1', '7', 'issue-request-1', 'hash', 2, 'confirmed', 'issue-7',
   '{"key":"7","title":"Stream imports"}', 1790000000000, 1790000000000);
INSERT INTO issue_brainstorms (id, owner_id, connection_id, generation, provider, repository_id, account_id, title, seed, roster, state, sequence,
  guidance_sequence, round, remaining, version, problem, updated_at, display_name) VALUES
  ('board-1', 'owner', 'connection-1', 2, 'github', 'repo-1', 'grant-copilot', 'Faster imports',
   '{"title":"Faster imports","body":"Large files time out.","labels":["performance"],"missingContext":["recent_issues"]}',
   '[{"peer":1,"model":"model-a","reasoningEffort":"high","credits":1.5},{"peer":2,"model":"model-b","reasoningEffort":null,"credits":null,"usageIncomplete":true}]',
   'published', 3, 1, 1, 2, 1, NULL, 1790000000000, 'Imports');
INSERT INTO issue_brainstorm_posts (board_id, sequence, round, peer, version, kind, text, posted_at) VALUES
  ('board-1', 1, 0, NULL, NULL, 'idea', 'Make imports faster.', 1790000000000),
  ('board-1', 2, 1, 1, NULL, 'proposal', 'Stream the rows.', 1790000000000),
  ('board-1', 3, 1, 2, 1, 'agree', 'Checked against the parser.', 1790000000000);
INSERT INTO issue_brainstorm_rounds (board_id, round, guidance_sequence, base_version, context_digest, attempt, stage, corrections) VALUES
  ('board-1', 1, 1, 0, 'context-digest', 1, 'complete', 0);
INSERT INTO issue_brainstorm_steps (board_id, round, stage, peer, status, corrected, problem, post_sequence) VALUES
  ('board-1', 1, 'propose', 1, 'submitted', 0, NULL, 2),
  ('board-1', 1, 'verdict', 2, 'submitted', 0, NULL, 3);
INSERT INTO issue_brainstorm_versions (board_id, version, round, guidance_sequence, candidate, digest) VALUES
  ('board-1', 1, 1, 1, '{"draft":{"title":"Stream imports","body":"Yield one row at a time.","labels":[]},"summary":"Stream rows."}', 'candidate-digest');
INSERT INTO issue_brainstorm_votes (board_id, version, guidance_sequence, peer, verdict, explanation) VALUES
  ('board-1', 1, 1, 2, 'agree', 'Checked against the parser.');
INSERT INTO issue_brainstorm_requests (owner_id, request_id, fingerprint, board_id, sequence) VALUES
  ('owner', 'board-request-1', 'fingerprint', 'board-1', 1);
INSERT INTO issue_brainstorm_publications (board_id, effect_id, version, state, result, created_at) VALUES
  ('board-1', 'publication-1', 1, 'confirmed', '{"key":"7","url":"https://github.com/example/widgets/issues/7","missingLabels":[],"unverified":[]}', 1790000000000);

INSERT INTO run_defaults (user_id, work_mode, planner_model, implementer_model, reviewer_model, updated_at, merger_model) VALUES
  ('owner', 'factory_managed', 'model-a', 'model-b', 'model-c', 1790000000000, NULL);
INSERT INTO runs (id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id, repo_owner, repo_name,
  provider_repo_id, default_branch, requester_login, requester_github_id, work_item_key, parent_issue_number, title, issue_url, work_mode, planner_model,
  implementer_model, reviewer_model, reviewer_same_family, state, pull_number, pull_url, pull_head_sha, next_poll_at, created_at, updated_at, sync_mode,
  owner_device_id, owner_device_name, ownership_epoch, snapshot_version, synced_snapshot_version, activity_finalized_at) VALUES
  ('run-1', 'owner', 'connection-1', 'repo-1', 'identity-repo', 2, 'grant-copilot', 'example', 'widgets', '1001', 'main', 'casey', '42', '7', 7,
   'Stream imports', 'https://github.com/example/widgets/issues/7', 'factory_managed', 'model-a', 'model-b', 'model-c', 0, 'working', 9,
   'https://github.com/example/widgets/pull/9', '7777777777777777777777777777777777777777', 1790000000000, 1790000000000, 1790000000000, 'owned',
   'instance-1', 'Desk', 1, 4, 3, NULL),
  ('run-2', 'owner', 'connection-1', 'repo-1', 'identity-repo', 2, 'grant-copilot', 'example', 'widgets', '1001', 'main', 'casey', '42', '8', 8,
   'Page results', 'https://github.com/example/widgets/issues/8', 'github_managed', 'model-a', 'model-b', 'model-c', 0, 'planning', NULL, NULL, NULL,
   1790000000000, 1790000000000, 1790000000000, 'mirrored', 'instance-2', 'Laptop', 2, 6, 6, NULL),
  ('run-3', 'owner', 'connection-1', 'repo-1', 'identity-repo', 2, 'grant-copilot', 'example', 'widgets', '1001', 'main', 'casey', '42', '6', 6,
   'Earlier work', 'https://github.com/example/widgets/issues/6', 'github_managed', 'model-a', 'model-b', 'model-c', 0, 'completed', NULL, NULL, NULL,
   1789000000000, 1789000000000, 1789000000000, 'owned', 'instance-1', 'Desk', 1, 9, 9, 1789000001000);
INSERT INTO run_plan_revisions (run_id, revision, plan_json, head_sha, outside_files, decision, feedback, decided_at, created_at) VALUES
  ('run-1', 1,
   '{"schemaVersion":2,"issueNumber":7,"summary":"Stream the rows, then page them.","goal":"Imports use constant memory.","nonGoals":["No portal changes."],"constraints":[],"risks":[{"risk":"Slow readers stall the parser.","mitigation":"Test a slow reader."}],"pieces":[{"id":"stream-rows","title":"Stream rows","scope":"Yield one row at a time.","targetPaths":["src/parser.ts"],"acceptanceChecks":["Memory stays flat","Empty files work"],"verification":["npm test"],"dependsOn":[],"visualEvidenceRequired":false},{"id":"page-results","title":"Page results","scope":"Return pages of 100 rows.","targetPaths":["src/routes.ts"],"acceptanceChecks":["A page has at most 100 rows"],"verification":["npm test"],"dependsOn":["stream-rows"],"visualEvidenceRequired":false}]}',
   '7777777777777777777777777777777777777777', 0, 'approve', NULL, 1790000000000, 1790000000000);
INSERT INTO run_pieces (run_id, piece_id, ordinal, title, scope, acceptance_checks, depends_on, state, pr_number, pr_url, head_sha, head_ref, closed_prs, updated_at) VALUES
  ('run-1', 'stream-rows', 1, 'Stream rows', 'Yield one row at a time.', '["Memory stays flat","Empty files work"]', '[]', 'in_review', 9,
   'https://github.com/example/widgets/pull/9', '7777777777777777777777777777777777777777', 'factory/run-1', '[{"number":5,"url":"https://github.com/example/widgets/pull/5"}]', 1790000000000),
  ('run-1', 'page-results', 2, 'Page results', 'Return pages of 100 rows.', '["A page has at most 100 rows"]', '["stream-rows"]', 'pending', NULL, NULL,
   NULL, NULL, '[]', 1790000000000);
-- Sessions, effects, turns and listings share one time, and later rows have smaller keys: only the order of insertion tells them apart.
INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, session_id, observed_at, active, usage_source, ai_credits, created_at, updated_at) VALUES
  ('session-c', 'run-1', NULL, 'planner', 'factory_managed', 'model-a', 'sdk-c', 1790000000000, 0, 'sdk', 1.25, 1790000000000, 1790000000000),
  ('session-b', 'run-1', 'stream-rows', 'implementer', 'factory_managed', 'model-b', 'sdk-b', 1790000000000, 0, NULL, NULL, 1790000000000, 1790000000000),
  ('session-a', 'run-1', 'stream-rows', 'reviewer', 'factory_managed', 'model-c', 'sdk-a', NULL, 1, NULL, NULL, 1790000000000, 1790000000000);
INSERT INTO run_review_rounds (run_id, piece_id, attempt, head_sha, reviewer_session, state, counted, verdict_json, created_at, updated_at) VALUES
  ('run-1', 'stream-rows', 1, '7777777777777777777777777777777777777777', 'session-a', 'concluded', 1,
   '{"schemaVersion":2,"pieceId":"stream-rows","round":1,"headSha":"7777777777777777777777777777777777777777","verdict":"changes_requested","summary":"One test is missing.","criteriaChecks":[{"index":0,"status":"pass","evidence":"Memory test."},{"index":1,"status":"fail","evidence":"No test for an empty file."}],"findings":[{"severity":"major","path":"src/parser.ts","line":4,"summary":"Test an empty file.","suggestion":"Add a test.","criterionIndex":1}]}',
   1790000000000, 1790000000000);
INSERT INTO run_effects (id, run_id, piece_id, kind, subject, state, provider_ref, connection_generation, attempts, reserved_at, updated_at) VALUES
  ('effect-c', 'run-1', NULL, 'push_branch', 'run:plan', 'confirmed', '7777777', 2, 1, 1790000000000, 1790000000000),
  ('effect-b', 'run-1', NULL, 'create_pull', 'run:pull', 'confirmed', 'pull-9', 2, 1, 1790000000000, 1790000000000),
  ('effect-a', 'run-1', NULL, 'mark_ready', 'run:ready', 'uncertain', NULL, 2, 1, 1790000000000, 1790000000000);
INSERT INTO run_requests (requester_id, request_id, kind, fingerprint, run_id, operation_id, created_at) VALUES
  ('owner', 'run-request-1', 'start', 'fingerprint', 'run-1', 'operation-1', 1790000000000);
INSERT INTO run_takeover_intents (run_id, requester_id, request_id, fingerprint, expected_epoch, target_epoch, expected_blob_sha, target_blob_sha,
  copilot_account_id, connection_generation, intent, clear_guidance, factory_managed_transfer, created_at, updated_at) VALUES
  ('run-2', 'owner', 'takeover-1', 'fingerprint', 2, 3, '8888888888888888888888888888888888888888', '9999999999999999999999999999999999999999',
   'grant-copilot', 2, 'resume', 0, 0, 1790000000000, 1790000000000);
INSERT INTO run_activity (id, run_id, piece_id, kind, label, occurred_at) VALUES
  (1, 'run-1', NULL, 'state', 'planning', 1790000000000),
  (2, 'run-1', 'stream-rows', 'tool', 'edit', 1790000000000);
INSERT INTO run_activity_events (seq, run_id, piece_id, session_row_id, runtime_source, event_id, source_version, sdk_type, category, level, status, title,
  payload_json, occurred_at) VALUES
  (5, 'run-1', NULL, NULL, 'engine', 'lifecycle-1', 'lifecycle-1', 'engine.state', 'lifecycle', 1, 'info', 'planning', '{"kind":"state","label":"planning"}', 1790000000000),
  (8, 'run-1', 'stream-rows', 'session-b', 'factory_managed', 'event-1', NULL, 'supervisor.status', 'tool', 4, 'succeeded', 'report_finding',
   '{"toolName":"report_finding"}', 1790000000000);
INSERT INTO run_conflict_stages (run_id, outcome, attempts, max_attempts, expected_base_sha, expected_head_sha, started_at, deadline_at, updated_at) VALUES
  ('run-3', 'resolved', 1, 3, 'base', 'head', 1789000000000, 1789001800000, 1789000000000);
INSERT INTO run_conflict_attempts (run_id, attempt, trigger, merger_model, expected_base_sha, expected_head_sha, state, outcome, created_at, updated_at) VALUES
  ('run-3', 1, 'automatic', 'model-b', 'base', 'head', 'completed', 'resolved', 1789000000000, 1789000000000);
INSERT INTO run_cost_checkpoints (run_id, stage, run_session_id, source, source_id, ai_credits, observation_marker, created_at, updated_at) VALUES
  ('run-1', 'planning', 'session-c', 'sdk', 'sdk-c', 1.25, 1, 1790000000000, 1790000000000);
INSERT INTO run_workspaces (run_id, branch_name, workspace_path, base_sha, state, created_at, updated_at) VALUES
  ('run-1', 'factory/run-1', 'run-1', '1111111111111111111111111111111111111111', 'busy', 1790000000000, 1790000000000);
INSERT INTO run_local_turns (session_row_id, run_id, pass_kind, base_sha, result_sha, status, started_at, ended_at, created_at, updated_at,
  status_history_json, agent_package, agent_name, agent_skills_json, agent_scripts_json) VALUES
  ('session-c', 'run-1', 'planner_initial', '1111111111111111111111111111111111111111', '7777777777777777777777777777777777777777', 'completed',
   1790000000000, 1790000000000, 1790000000000, 1790000000000,
   '[{"status":"queued","at":1790000000000},{"status":"completed","at":1790000000000,"note":"Plan written."}]',
   'factory-planner', 'planner', '["factory-planner"]', '["validate-plan.mjs"]'),
  ('session-b', 'run-1', 'implement_piece', '7777777777777777777777777777777777777777', NULL, 'failed', 1790000000000, 1790000000000, 1790000000000,
   1790000000000, '[]', NULL, NULL, '[]', '[]'),
  ('session-a', 'run-1', 'review_piece', '7777777777777777777777777777777777777777', NULL, 'running', 1790000000000, NULL, 1790000000000,
   1790000000000, '[]', NULL, NULL, '[]', '[]');
INSERT INTO run_local_history (run_id, path, bytes) VALUES ('run-1', 'history/run-1/plans/1.json', CAST('{"revision":1}' AS BLOB));

INSERT INTO job_instance_meta (id, instance_id, created_at) VALUES (1, 'inst-0a1b2c3d', 1790000000000);
INSERT INTO job_branch_sync (connection_id, user_id, synced_head_sha, last_synced_at) VALUES
  ('connection-1', 'owner', '4444444444444444444444444444444444444444', 1790000000000);
INSERT INTO job_records (connection_id, user_id, job_id, blob_sha, name, description, status, current_version, cron, timezone, target_branch, model,
  reasoning_effort, runtime, skills_json, mcp_servers_json, output_policy, created_at, updated_at, deleted_at) VALUES
  ('connection-1', 'owner', 'daily-triage', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Daily triage', 'Sort new issues.', 'active', 1, '0 6 * * *', 'UTC',
   'main', 'model-a', 'medium', 'factory_managed', '[]', '[]', 'draft_issues', '2026-12-20T06:00:00.000Z', '2026-12-20T06:00:00.123Z', NULL);
INSERT INTO job_versions (connection_id, job_id, version, blob_sha, saved_at, note, contract_json, instructions) VALUES
  ('connection-1', 'daily-triage', 1, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '2026-12-20T06:00:00.000Z', 'First version.',
   '{"cron":"0 6 * * *","timezone":"UTC","targetBranch":"main","model":"model-a","reasoningEffort":"medium","runtime":"factory_managed","skills":[],"mcpServers":[],"outputPolicy":"draft_issues"}',
   'Read new issues and suggest labels.');
INSERT INTO job_runs (connection_id, job_id, run_key, blob_sha, run_number, trigger, scheduled_slot, version, claimed_by_instance_id, lease_expires_at,
  started_at, finished_at, duration_sec, runtime, model, reasoning_effort, output_policy, credits, outcome, summary, error_detail, external_ref_json,
  input_snapshot_json, output_json, drafts_json) VALUES
  ('connection-1', 'daily-triage', 's-20261220T060000Z', 'cccccccccccccccccccccccccccccccccccccccc', 1, 'schedule', '2026-12-20T06:00:00.000Z', 1,
   'inst-0a1b2c3d', '2026-12-20T06:30:00.000Z', '2026-12-20T06:00:01.250Z', '2026-12-20T06:01:01.250Z', 60, 'factory_managed', 'model-a', 'medium',
   'draft_issues', 0.5, 'needs_decision', 'One draft.', NULL, NULL,
   '{"targetBranch":"main","instructionsDigest":"0a1b2c3d","contextSummary":"Two new issues.","contextDigest":"0a1b2c3e"}',
   '{"reportMarkdown":"# Report","truncated":false}',
   '[{"id":"draft-1","kind":"issue","title":"Label imports","summary":"Add a label.","body":"Please label it.","labels":["performance","imports"],"status":"pending","publishedAt":null,"publishedUrl":null,"publishedNumber":null}]'),
  ('connection-1', 'daily-triage', 'm-1', 'dddddddddddddddddddddddddddddddddddddddd', 2, 'manual', NULL, 1, 'inst-0a1b2c3d', '2026-12-20T07:30:00.000Z',
   '2026-12-20T07:00:00.000Z', NULL, 0, 'github_managed', 'model-a', 'medium', 'draft_pr', NULL, 'running', 'Started.', NULL,
   '{"issueNumber":10,"issueUrl":"https://github.com/example/widgets/issues/10","taskId":null,"taskUrl":null,"pullNumber":null,"pullUrl":null}',
   NULL, NULL, '[]');
INSERT INTO job_draft_publish_effects (id, user_id, connection_id, job_id, run_key, draft_id, request_id, request_hash, state, issue_number, issue_url,
  created_at, updated_at) VALUES
  ('draft-effect-1', 'owner', 'connection-1', 'daily-triage', 's-20261220T060000Z', 'draft-0', 'draft-request-1',
   'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', 'confirmed', 11, 'https://github.com/example/widgets/issues/11', 1790000000000, 1790000000000);
INSERT INTO job_github_launch_effects (id, user_id, connection_id, job_id, run_key, state, issue_number, issue_url, created_at, updated_at) VALUES
  ('launch-effect-1', 'owner', 'connection-1', 'daily-triage', 'm-1', 'confirmed', 10, 'https://github.com/example/widgets/issues/10', 1790000000000, 1790000000000);
INSERT INTO job_pending_completions (connection_id, user_id, job_id, run_key, run_doc_json, attempts, created_at, updated_at) VALUES
  ('connection-1', 'owner', 'daily-triage', 'm-1', '{"schemaVersion":1,"kind":"software-factory-job-run","jobId":"daily-triage","runKey":"m-1"}', 0, 1790000000000, 1790000000000);

INSERT INTO skills (id, name, origin, archived_at, created_at) VALUES ('skill-1', 'repo-conventions', 'owner', NULL, 1790000000000);
INSERT INTO skill_versions (skill_id, version, content_hash, description, hidden_characters, author, source_release, note, created_at) VALUES
  ('skill-1', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'How this repository works.', 0, 'owner', NULL, 'First.', 1790000000000);
INSERT INTO skill_files (skill_id, version, path, encoding, content) VALUES ('skill-1', 1, 'SKILL.md', 'text', CAST('# Conventions' AS BLOB));
INSERT INTO agents (id, name, origin, source_agent, created_at) VALUES ('agent-1', 'careful-reviewer', 'owner', NULL, 1790000000000);
INSERT INTO agent_versions (agent_id, version, content_hash, description, phase, model, skills_json, tools_json, agent_md, hidden_characters, author,
  source_release, note, git_branch, git_path, git_commit_sha, created_at) VALUES
  ('agent-1', 1, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'Reviews with care.', 'review', NULL, '["repo-conventions"]',
   '["view","grep"]', '# Reviewer', 0, 'owner', NULL, NULL, 'main', 'agents/careful-reviewer.agent.md', NULL, 1790000000000);
INSERT INTO plugins (id, name, description, source_kind, archived_at, created_at) VALUES ('plugin-1', 'docs-kit', 'Docs tools.', 'authored', NULL, 1790000000000);
INSERT INTO plugin_versions (plugin_id, version, tree_hash, source_kind, description, hidden_characters, parts_json, author, note, created_at) VALUES
  ('plugin-1', 1, 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'authored', 'Docs tools.', 0,
   '{"agents":0,"skills":1,"mcpServers":1,"docs":2,"scripts":0,"unsupported":0}', 'owner', NULL, 1790000000000);
INSERT INTO plugin_files (plugin_id, version, path, mode, encoding, content, part_kind) VALUES
  ('plugin-1', 1, 'README.md', '100644', 'text', CAST('# Docs kit' AS BLOB), 'doc');
INSERT INTO mcp_servers (id, name, origin, archived_at, created_at, owner_plugin_id) VALUES
  ('server-1', 'docs', 'owner', NULL, 1790000000000, NULL),
  ('server-2', 'old-runner-docs', 'owner', NULL, 1790000000000, NULL);
INSERT INTO mcp_server_versions (server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json, author, source_release, note, created_at) VALUES
  ('server-1', 1, 'http', '{"url":"https://docs.example","headers":{"Authorization":"${secret:TOKEN}"}}', 30000, 'https://docs.example', '[]', 'owner', NULL, NULL, 1790000000000),
  ('server-2', 1, 'local', '{"command":"npx","args":["-y","docs-mcp"],"env":{}}', 30000, '["npx","-y","docs-mcp"]', '[{"name":"find"}]', 'owner', NULL, NULL, 1790000000000);
INSERT INTO mcp_server_secrets (server_id, name, vault_ref, confirmed_target, changed_at) VALUES
  ('server-1', 'TOKEN', 'vault-mcp', 'https://docs.example', 1790000000000);
INSERT INTO mcp_tool_listings (id, server_id, listed_version, target, source, tools_json, listed_at, accepted_at) VALUES
  ('listing-c', 'server-1', 1, 'https://docs.example', 'listed', '[]', 1790000000000, 1790000000000),
  ('listing-b', 'server-1', 1, 'https://docs.example', 'listed',
   '[{"name":"find","description":"Find a page.","inputSchema":{"type":"object"},"readOnly":true,"definitionHash":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","hiddenCharacters":0}]',
   1790000000000, 1790000000000),
  ('listing-a', 'server-2', 1, '["npx","-y","docs-mcp"]', 'runner', '[]', 1790000000000, 1790000000000);

CREATE UNIQUE INDEX agents_unique_name ON agents (lower(name));

CREATE INDEX artifact_effects_unsettled
  ON artifact_effects(connection_id, state) WHERE state IN ('in_flight', 'uncertain');

CREATE INDEX artifact_metadata_outbox_due
  ON artifact_metadata_outbox(next_attempt_at, connection_id);

CREATE INDEX connector_profiles_by_owner ON connector_profiles(user_id, id, generation DESC);

CREATE INDEX identity_linked_flows_pending
  ON identity_linked_flows(expires_at) WHERE state = 'pending';

CREATE INDEX issue_brainstorm_publications_unsettled ON issue_brainstorm_publications(state)
  WHERE state IN ('reserved','in_flight','uncertain');

CREATE INDEX issue_brainstorms_library ON issue_brainstorms(owner_id, updated_at DESC, id);

CREATE INDEX issue_brainstorms_scoped ON issue_brainstorms(owner_id,connection_id,generation,updated_at DESC,id);

CREATE INDEX job_runs_active ON job_runs(outcome) WHERE outcome = 'running';

CREATE UNIQUE INDEX local_git_prepared ON local_git_operations(user_id,repository_id)
  WHERE state='prepared';

CREATE UNIQUE INDEX management_one_active_flow
  ON management_flows (session_hash) WHERE state IN ('pending','ready');

CREATE INDEX management_poll_queue ON management_flows (state,next_poll);

CREATE INDEX mcp_servers_by_owner_plugin ON mcp_servers (owner_plugin_id) WHERE owner_plugin_id IS NOT NULL;

CREATE UNIQUE INDEX mcp_servers_unique_name ON mcp_servers (lower(name));

CREATE INDEX mcp_tool_listings_by_version ON mcp_tool_listings (server_id, listed_version);

CREATE INDEX oauth_intents_expiry ON oauth_intents (expires_at);

CREATE UNIQUE INDEX plugins_unique_name ON plugins (lower(name));

CREATE INDEX portal_sessions_expiry ON portal_sessions (expires_at);

CREATE UNIQUE INDEX one_current_connection_per_user_repo
  ON repo_connections (user_id, repo_id) WHERE retired_at IS NULL;

CREATE INDEX repo_connector_bindings_by_profile
  ON repo_connector_bindings(profile_id, profile_generation, connection_id);

CREATE INDEX repository_issue_updates_unsettled
  ON repository_issue_updates(connection_id, updated_at) WHERE state IN ('in_flight', 'uncertain');

CREATE UNIQUE INDEX repository_sync_in_flight
  ON repository_sync(connection_id,generation) WHERE state IN ('queued','running');

CREATE INDEX repository_sync_queue ON repository_sync(state,created_at,id);

CREATE INDEX run_activity_by_run ON run_activity(run_id, id DESC);

CREATE INDEX run_activity_events_by_run
  ON run_activity_events(run_id, seq);

CREATE INDEX run_activity_events_by_run_level
  ON run_activity_events(run_id, level, seq);

CREATE INDEX run_activity_events_by_session
  ON run_activity_events(run_id, session_row_id, seq);

CREATE UNIQUE INDEX run_activity_events_dedup
  ON run_activity_events(run_id, source_version)
  WHERE source_version IS NOT NULL;

CREATE INDEX run_activity_events_prune
  ON run_activity_events(run_id, level)
  WHERE level >= 4;

CREATE INDEX run_conflict_attempts_by_run
  ON run_conflict_attempts(run_id, attempt);

CREATE INDEX run_cost_checkpoints_by_run ON run_cost_checkpoints(run_id, stage, observation_marker);

CREATE INDEX run_cost_checkpoints_by_session ON run_cost_checkpoints(run_id, run_session_id);

CREATE INDEX run_effects_unsettled ON run_effects(run_id) WHERE state IN ('in_flight', 'uncertain', 'failed');

CREATE INDEX run_local_turns_active ON run_local_turns(run_id) WHERE status IN ('queued', 'running');

CREATE UNIQUE INDEX one_approved_revision ON run_plan_revisions(run_id) WHERE decision = 'approve';

CREATE UNIQUE INDEX one_active_implementer ON run_sessions(run_id, piece_id) WHERE role = 'implementer' AND active = 1;

CREATE UNIQUE INDEX one_active_planner ON run_sessions(run_id) WHERE role = 'planner' AND active = 1;

CREATE UNIQUE INDEX one_active_resolver ON run_sessions(run_id) WHERE role = 'resolver' AND active = 1;

CREATE UNIQUE INDEX one_active_reviewer ON run_sessions(run_id, piece_id, head_sha) WHERE role = 'reviewer' AND active = 1;

CREATE UNIQUE INDEX run_session_ids ON run_sessions(session_id)
  WHERE session_id IS NOT NULL AND work_mode = 'factory_managed';

CREATE UNIQUE INDEX run_session_run_identity ON run_sessions(run_id, id);

CREATE INDEX run_sessions_insights_order ON run_sessions(run_id, created_at);

CREATE INDEX run_sessions_insights_scope ON run_sessions(run_id, coalesce(observed_at, updated_at));

CREATE INDEX run_sessions_insights_window ON run_sessions(coalesce(observed_at, updated_at), run_id);

CREATE UNIQUE INDEX one_active_run_per_issue ON runs(repo_id, work_item_key)
  WHERE sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed');

CREATE INDEX runs_by_connection ON runs(connection_id, created_at DESC, id);

CREATE INDEX runs_due ON runs(next_poll_at)
  WHERE sync_mode = 'owned' AND state NOT IN ('completed', 'rejected', 'stopped', 'failed');

CREATE INDEX runs_insights_scope ON runs(requester_id, connection_id, repo_id, id);

CREATE INDEX runs_pending_activity_finalization
  ON runs(updated_at)
  WHERE activity_finalized_at IS NULL
    AND state IN ('completed', 'rejected', 'stopped', 'failed');

CREATE UNIQUE INDEX skills_unique_name ON skills (lower(name));

CREATE TRIGGER agent_versions_immutable BEFORE UPDATE ON agent_versions
  BEGIN SELECT RAISE(ABORT, 'agent versions are immutable'); END;

CREATE TRIGGER mcp_server_versions_immutable BEFORE UPDATE ON mcp_server_versions
  BEGIN SELECT RAISE(ABORT, 'server versions are immutable'); END;

CREATE TRIGGER mcp_tool_listings_current_insert BEFORE INSERT ON mcp_tool_listings
  WHEN NEW.source <> 'listed'
  BEGIN SELECT RAISE(ABORT, 'historical tool listings are read-only'); END;

CREATE TRIGGER mcp_tool_listings_current_update BEFORE UPDATE ON mcp_tool_listings
  WHEN OLD.source <> 'listed' OR NEW.source <> 'listed'
  BEGIN SELECT RAISE(ABORT, 'historical tool listings are read-only'); END;

CREATE TRIGGER plugin_files_immutable BEFORE UPDATE ON plugin_files
  BEGIN SELECT RAISE(ABORT, 'plugin files are immutable'); END;

CREATE TRIGGER plugin_versions_immutable BEFORE UPDATE ON plugin_versions
  BEGIN SELECT RAISE(ABORT, 'plugin versions are immutable'); END;

CREATE TRIGGER skill_files_immutable BEFORE UPDATE ON skill_files
  BEGIN SELECT RAISE(ABORT, 'skill files are immutable'); END;

CREATE TRIGGER skill_versions_immutable BEFORE UPDATE ON skill_versions
  BEGIN SELECT RAISE(ABORT, 'skill versions are immutable'); END;

PRAGMA user_version = 56;
