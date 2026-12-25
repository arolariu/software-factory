-- The last lists and small records move out of JSON, and job times become milliseconds. A value that the new column can't
-- hold must stop the upgrade, but SQLite would turn a JSON number into text. So a required value of the wrong JSON type
-- becomes empty, and an optional one becomes x'', which no text or integer column accepts.

-- These five columns had no check, and reading broken JSON would fail without naming a table. As the number 0 they fail
-- like any other value of the wrong type.
UPDATE job_versions SET contract_json = '0' WHERE json_valid(contract_json) = 0;
UPDATE job_runs SET external_ref_json = '0' WHERE json_valid(external_ref_json) = 0;
UPDATE job_runs SET input_snapshot_json = '0' WHERE json_valid(input_snapshot_json) = 0;
UPDATE job_runs SET output_json = '0' WHERE json_valid(output_json) = 0;
UPDATE job_runs SET drafts_json = '0' WHERE json_valid(drafts_json) = 0;

-- An entry that is no object, and a list that is no array, become a draft without values, which the table refuses.
CREATE TEMP VIEW stored_drafts AS
  SELECT r.connection_id, r.job_id, r.run_key, e.key + 1 AS ordinal, CASE e.type WHEN 'object' THEN e.value ELSE '{}' END AS draft
  FROM job_runs r, json_each(r.drafts_json) e WHERE json_type(r.drafts_json) = 'array'
  UNION ALL SELECT connection_id, job_id, run_key, 1, '{}' FROM job_runs WHERE json_type(drafts_json) <> 'array';

-- Every job time as milliseconds, exactly as the program reads it: further decimals are cut off. A text of any other form has
-- no entry, because SQLite would also read "now" or a plain number as a time.
CREATE TEMP TABLE job_times (text TEXT PRIMARY KEY, ms INTEGER NOT NULL) WITHOUT ROWID;
INSERT INTO job_times (text, ms)
  SELECT text, CAST(round(unixepoch(substr(text, 1, min(length(text) - 1, 23)) || 'Z', 'subsec') * 1000) AS INTEGER) AS ms
  FROM (
    SELECT created_at AS text FROM job_records UNION SELECT updated_at FROM job_records UNION SELECT deleted_at FROM job_records
    UNION SELECT last_schedule_error_at FROM job_records UNION SELECT saved_at FROM job_versions
    UNION SELECT scheduled_slot FROM job_runs UNION SELECT lease_expires_at FROM job_runs
    UNION SELECT started_at FROM job_runs UNION SELECT finished_at FROM job_runs
    UNION SELECT draft ->> '$.publishedAt' FROM stored_drafts WHERE json_type(draft, '$.publishedAt') = 'text'
    UNION SELECT draft ->> '$.publishClaimExpiresAt' FROM stored_drafts WHERE json_type(draft, '$.publishClaimExpiresAt') = 'text'
  )
  WHERE ms IS NOT NULL AND (text GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'
    OR (text GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9]*Z' AND substr(text, 21, length(text) - 21) NOT GLOB '*[^0-9]*'));

CREATE TABLE new_job_records (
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
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  last_schedule_error_code TEXT CHECK (last_schedule_error_code IS NULL OR length(last_schedule_error_code) BETWEEN 1 AND 80),
  last_schedule_error_at INTEGER,
  PRIMARY KEY (connection_id, job_id),
  CHECK ((status = 'deleted' AND deleted_at IS NOT NULL) OR (status <> 'deleted' AND deleted_at IS NULL)),
  CHECK (
    (last_schedule_error_code IS NULL AND last_schedule_error_at IS NULL)
    OR (last_schedule_error_code IS NOT NULL AND last_schedule_error_at IS NOT NULL)
  )
) STRICT;
INSERT INTO new_job_records (connection_id, user_id, job_id, blob_sha, name, description, status, current_version, cron, timezone,
    target_branch, model, reasoning_effort, runtime, output_policy, created_at, updated_at, deleted_at, last_schedule_error_code,
    last_schedule_error_at)
  SELECT connection_id, user_id, job_id, blob_sha, name, description, status, current_version, cron, timezone,
    target_branch, model, reasoning_effort, runtime, output_policy,
    (SELECT ms FROM job_times WHERE text = created_at),
    (SELECT ms FROM job_times WHERE text = updated_at),
    CASE WHEN deleted_at IS NOT NULL THEN coalesce((SELECT ms FROM job_times WHERE text = deleted_at), x'') END,
    last_schedule_error_code,
    CASE WHEN last_schedule_error_at IS NOT NULL THEN coalesce((SELECT ms FROM job_times WHERE text = last_schedule_error_at), x'') END
  FROM job_records ORDER BY rowid;
DROP TABLE job_records;
ALTER TABLE new_job_records RENAME TO job_records;

CREATE TABLE new_job_versions (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  job_id TEXT NOT NULL CHECK (
    length(job_id) BETWEEN 1 AND 63
    AND job_id NOT GLOB '*[^a-z0-9-]*'
    AND job_id NOT LIKE '-%'
    AND job_id NOT LIKE '%-'
  ),
  version INTEGER NOT NULL CHECK (version >= 1),
  blob_sha TEXT NOT NULL CHECK (length(blob_sha) BETWEEN 40 AND 64 AND blob_sha NOT GLOB '*[^0-9a-f]*'),
  saved_at INTEGER NOT NULL,
  note TEXT NOT NULL CHECK (length(note) <= 500),
  cron TEXT NOT NULL CHECK (length(cron) BETWEEN 1 AND 128),
  timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 128),
  target_branch TEXT NOT NULL CHECK (length(target_branch) BETWEEN 1 AND 255),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  instructions TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, version)
) STRICT;
INSERT INTO new_job_versions (connection_id, job_id, version, blob_sha, saved_at, note, cron, timezone, target_branch, model,
    reasoning_effort, runtime, output_policy, instructions)
  SELECT connection_id, job_id, version, blob_sha, (SELECT ms FROM job_times WHERE text = saved_at), note,
    CASE json_type(contract_json, '$.cron') WHEN 'text' THEN contract_json ->> '$.cron' END,
    CASE json_type(contract_json, '$.timezone') WHEN 'text' THEN contract_json ->> '$.timezone' END,
    CASE json_type(contract_json, '$.targetBranch') WHEN 'text' THEN contract_json ->> '$.targetBranch' END,
    CASE json_type(contract_json, '$.model') WHEN 'text' THEN contract_json ->> '$.model' END,
    CASE json_type(contract_json, '$.reasoningEffort') WHEN 'text' THEN contract_json ->> '$.reasoningEffort' END,
    CASE json_type(contract_json, '$.runtime') WHEN 'text' THEN contract_json ->> '$.runtime' END,
    CASE json_type(contract_json, '$.outputPolicy') WHEN 'text' THEN contract_json ->> '$.outputPolicy' END,
    instructions
  FROM job_versions ORDER BY rowid;
DROP TABLE job_versions;
ALTER TABLE new_job_versions RENAME TO job_versions;

CREATE TABLE new_job_runs (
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
  scheduled_slot INTEGER,
  version INTEGER NOT NULL CHECK (version >= 1),
  claimed_by_instance_id TEXT NOT NULL CHECK (length(claimed_by_instance_id) BETWEEN 1 AND 128),
  lease_expires_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_sec INTEGER NOT NULL DEFAULT 0 CHECK (duration_sec >= 0),
  runtime TEXT NOT NULL CHECK (runtime IN ('factory_managed', 'github_managed')),
  model TEXT NOT NULL CHECK (length(model) <= 128),
  reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  output_policy TEXT NOT NULL CHECK (output_policy IN ('report_only', 'draft_issues', 'draft_pr')),
  credits REAL CHECK (credits IS NULL OR credits >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'needs_decision', 'failed')),
  summary TEXT NOT NULL CHECK (length(summary) <= 2000),
  error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 4000),
  ref_issue_number INTEGER,
  ref_issue_url TEXT,
  ref_task_id TEXT,
  ref_task_url TEXT,
  ref_pull_number INTEGER,
  ref_pull_url TEXT,
  input_target_branch TEXT,
  input_instructions_digest TEXT,
  input_context_summary TEXT,
  input_context_digest TEXT,
  report_markdown TEXT,
  report_truncated INTEGER CHECK (report_truncated IN (0, 1)),
  PRIMARY KEY (connection_id, job_id, run_key),
  CHECK ((trigger = 'schedule' AND scheduled_slot IS NOT NULL) OR (trigger = 'manual' AND scheduled_slot IS NULL)),
  CHECK (
    (input_target_branch IS NULL) = (input_instructions_digest IS NULL)
    AND (input_target_branch IS NULL) = (input_context_summary IS NULL)
    AND (input_target_branch IS NULL) = (input_context_digest IS NULL)
  ),
  CHECK ((report_markdown IS NULL) = (report_truncated IS NULL))
) STRICT;
INSERT INTO new_job_runs (connection_id, job_id, run_key, blob_sha, run_number, trigger, scheduled_slot, version,
    claimed_by_instance_id, lease_expires_at, started_at, finished_at, duration_sec, runtime, model, reasoning_effort,
    output_policy, credits, outcome, summary, error_detail, ref_issue_number, ref_issue_url, ref_task_id, ref_task_url,
    ref_pull_number, ref_pull_url, input_target_branch, input_instructions_digest, input_context_summary, input_context_digest,
    report_markdown, report_truncated)
  SELECT connection_id, job_id, run_key, blob_sha, run_number, trigger,
    CASE WHEN scheduled_slot IS NOT NULL THEN coalesce((SELECT ms FROM job_times WHERE text = scheduled_slot), x'') END, version, claimed_by_instance_id,
    (SELECT ms FROM job_times WHERE text = lease_expires_at),
    (SELECT ms FROM job_times WHERE text = started_at),
    CASE WHEN finished_at IS NOT NULL THEN coalesce((SELECT ms FROM job_times WHERE text = finished_at), x'') END,
    duration_sec, runtime, model, reasoning_effort, output_policy, credits, outcome, summary, error_detail,
    CASE WHEN json_type(external_ref_json) <> 'object' THEN x''
      WHEN coalesce(json_type(external_ref_json, '$.issueNumber'), 'null') IN ('null', 'integer') THEN external_ref_json ->> '$.issueNumber' ELSE x'' END,
    CASE WHEN coalesce(json_type(external_ref_json, '$.issueUrl'), 'null') IN ('null', 'text')
      THEN external_ref_json ->> '$.issueUrl' ELSE x'' END,
    CASE WHEN coalesce(json_type(external_ref_json, '$.taskId'), 'null') IN ('null', 'text')
      THEN external_ref_json ->> '$.taskId' ELSE x'' END,
    CASE WHEN coalesce(json_type(external_ref_json, '$.taskUrl'), 'null') IN ('null', 'text')
      THEN external_ref_json ->> '$.taskUrl' ELSE x'' END,
    CASE WHEN coalesce(json_type(external_ref_json, '$.pullNumber'), 'null') IN ('null', 'integer')
      THEN external_ref_json ->> '$.pullNumber' ELSE x'' END,
    CASE WHEN coalesce(json_type(external_ref_json, '$.pullUrl'), 'null') IN ('null', 'text')
      THEN external_ref_json ->> '$.pullUrl' ELSE x'' END,
    CASE WHEN json_type(input_snapshot_json, '$.targetBranch') = 'text'
      THEN input_snapshot_json ->> '$.targetBranch' WHEN input_snapshot_json IS NOT NULL THEN x'' END,
    CASE WHEN json_type(input_snapshot_json, '$.instructionsDigest') = 'text'
      THEN input_snapshot_json ->> '$.instructionsDigest' WHEN input_snapshot_json IS NOT NULL THEN x'' END,
    CASE WHEN json_type(input_snapshot_json, '$.contextSummary') = 'text'
      THEN input_snapshot_json ->> '$.contextSummary' WHEN input_snapshot_json IS NOT NULL THEN x'' END,
    CASE WHEN json_type(input_snapshot_json, '$.contextDigest') = 'text'
      THEN input_snapshot_json ->> '$.contextDigest' WHEN input_snapshot_json IS NOT NULL THEN x'' END,
    CASE WHEN json_type(output_json, '$.reportMarkdown') = 'text'
      THEN output_json ->> '$.reportMarkdown' WHEN output_json IS NOT NULL THEN x'' END,
    CASE WHEN json_type(output_json, '$.truncated') IN ('true', 'false')
      THEN output_json ->> '$.truncated' WHEN output_json IS NOT NULL THEN x'' END
  FROM job_runs ORDER BY rowid;

CREATE TABLE job_run_drafts (
  connection_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  draft_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pr')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'publishing', 'published', 'discarded')),
  published_at INTEGER,
  published_url TEXT,
  published_number INTEGER,
  claimed_by TEXT,
  claim_expires_at INTEGER,
  PRIMARY KEY (connection_id, job_id, run_key, ordinal),
  FOREIGN KEY (connection_id, job_id, run_key) REFERENCES job_runs(connection_id, job_id, run_key) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE job_run_draft_labels (
  connection_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  draft_ordinal INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY (connection_id, job_id, run_key, draft_ordinal, ordinal),
  FOREIGN KEY (connection_id, job_id, run_key, draft_ordinal)
    REFERENCES job_run_drafts(connection_id, job_id, run_key, ordinal) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
INSERT INTO job_run_drafts (connection_id, job_id, run_key, ordinal, draft_id, kind, title, summary, body, status, published_at,
    published_url, published_number, claimed_by, claim_expires_at)
  SELECT connection_id, job_id, run_key, ordinal,
    CASE json_type(draft, '$.id') WHEN 'text' THEN draft ->> '$.id' END,
    CASE json_type(draft, '$.kind') WHEN 'text' THEN draft ->> '$.kind' END,
    CASE json_type(draft, '$.title') WHEN 'text' THEN draft ->> '$.title' END,
    CASE json_type(draft, '$.summary') WHEN 'text' THEN draft ->> '$.summary' END,
    CASE json_type(draft, '$.body') WHEN 'text' THEN draft ->> '$.body' END,
    CASE json_type(draft, '$.status') WHEN 'text' THEN draft ->> '$.status' END,
    CASE WHEN draft ->> '$.publishedAt' IS NOT NULL THEN coalesce((SELECT ms FROM job_times WHERE text = draft ->> '$.publishedAt'), x'') END,
    CASE WHEN coalesce(json_type(draft, '$.publishedUrl'), 'null') IN ('null', 'text')
      THEN draft ->> '$.publishedUrl' ELSE x'' END,
    CASE WHEN coalesce(json_type(draft, '$.publishedNumber'), 'null') IN ('null', 'integer')
      THEN draft ->> '$.publishedNumber' ELSE x'' END,
    CASE WHEN coalesce(json_type(draft, '$.publishClaimedBy'), 'null') IN ('null', 'text')
      THEN draft ->> '$.publishClaimedBy' ELSE x'' END,
    CASE WHEN draft ->> '$.publishClaimExpiresAt' IS NOT NULL THEN coalesce((SELECT ms FROM job_times WHERE text = draft ->> '$.publishClaimExpiresAt'), x'') END
  FROM stored_drafts;
INSERT INTO job_run_draft_labels (connection_id, job_id, run_key, draft_ordinal, ordinal, label)
  SELECT d.connection_id, d.job_id, d.run_key, d.ordinal, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM stored_drafts d, json_each(d.draft, '$.labels') e WHERE json_type(d.draft, '$.labels') = 'array'
  UNION ALL SELECT connection_id, job_id, run_key, ordinal, 1, NULL FROM stored_drafts WHERE json_type(draft, '$.labels') IS NOT 'array';
DROP VIEW stored_drafts;
DROP TABLE job_times;
DROP TABLE job_runs;
ALTER TABLE new_job_runs RENAME TO job_runs;
CREATE INDEX job_runs_active ON job_runs(outcome) WHERE outcome = 'running';

CREATE TABLE new_job_pending_completions (
  connection_id TEXT NOT NULL REFERENCES repo_connections(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  job_id TEXT NOT NULL,
  run_key TEXT NOT NULL,
  run_doc_json TEXT NOT NULL CHECK (json_valid(run_doc_json)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 253402300799999),
  updated_at INTEGER NOT NULL CHECK (updated_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (connection_id, job_id, run_key)
) STRICT;
INSERT INTO new_job_pending_completions (connection_id, user_id, job_id, run_key, run_doc_json, attempts, created_at, updated_at)
  SELECT connection_id, user_id, job_id, run_key, CASE json_valid(run_doc_json) WHEN 1 THEN run_doc_json END, attempts, created_at,
    updated_at
  FROM job_pending_completions ORDER BY rowid;
DROP TABLE job_pending_completions;
ALTER TABLE new_job_pending_completions RENAME TO job_pending_completions;

CREATE TABLE agent_version_skills (
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (agent_id, version, ordinal),
  FOREIGN KEY (agent_id, version) REFERENCES agent_versions(agent_id, version) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TRIGGER agent_version_skills_immutable BEFORE UPDATE ON agent_version_skills
  BEGIN SELECT RAISE(ABORT, 'agent versions are immutable'); END;

CREATE TABLE agent_version_tools (
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (agent_id, version, ordinal),
  FOREIGN KEY (agent_id, version) REFERENCES agent_versions(agent_id, version) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TRIGGER agent_version_tools_immutable BEFORE UPDATE ON agent_version_tools
  BEGIN SELECT RAISE(ABORT, 'agent versions are immutable'); END;
INSERT INTO agent_version_skills (agent_id, version, ordinal, name)
  SELECT v.agent_id, v.version, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM agent_versions v, json_each(v.skills_json) e WHERE json_type(v.skills_json) = 'array'
  UNION ALL SELECT agent_id, version, 1, NULL FROM agent_versions WHERE json_type(skills_json) <> 'array';
INSERT INTO agent_version_tools (agent_id, version, ordinal, name)
  SELECT v.agent_id, v.version, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM agent_versions v, json_each(v.tools_json) e WHERE json_type(v.tools_json) = 'array'
  UNION ALL SELECT agent_id, version, 1, NULL FROM agent_versions WHERE json_type(tools_json) <> 'array';
ALTER TABLE agent_versions DROP COLUMN skills_json;
ALTER TABLE agent_versions DROP COLUMN tools_json;

CREATE TABLE new_plugin_versions (
  plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  tree_hash TEXT NOT NULL CHECK (length(tree_hash) = 64),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('authored', 'archive')),
  source_archive_sha256 TEXT CHECK (source_archive_sha256 IS NULL OR length(source_archive_sha256) = 64),
  description TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  agent_count INTEGER NOT NULL CHECK (agent_count >= 0),
  skill_count INTEGER NOT NULL CHECK (skill_count >= 0),
  mcp_server_count INTEGER NOT NULL CHECK (mcp_server_count >= 0),
  doc_count INTEGER NOT NULL CHECK (doc_count >= 0),
  script_count INTEGER NOT NULL CHECK (script_count >= 0),
  unsupported_count INTEGER NOT NULL CHECK (unsupported_count >= 0),
  author TEXT NOT NULL CHECK (author IN ('owner')),
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version)
) STRICT;
INSERT INTO new_plugin_versions (plugin_id, version, tree_hash, source_kind, source_archive_sha256, description, hidden_characters,
    agent_count, skill_count, mcp_server_count, doc_count, script_count, unsupported_count, author, note, created_at)
  SELECT plugin_id, version, tree_hash, source_kind, source_archive_sha256, description, hidden_characters,
    CASE json_type(parts_json, '$.agents') WHEN 'integer' THEN parts_json ->> '$.agents' END,
    CASE json_type(parts_json, '$.skills') WHEN 'integer' THEN parts_json ->> '$.skills' END,
    CASE json_type(parts_json, '$.mcpServers') WHEN 'integer' THEN parts_json ->> '$.mcpServers' END,
    CASE json_type(parts_json, '$.docs') WHEN 'integer' THEN parts_json ->> '$.docs' END,
    CASE json_type(parts_json, '$.scripts') WHEN 'integer' THEN parts_json ->> '$.scripts' END,
    CASE json_type(parts_json, '$.unsupported') WHEN 'integer' THEN parts_json ->> '$.unsupported' END,
    author, note, created_at
  FROM plugin_versions ORDER BY rowid;
DROP TABLE plugin_versions;
ALTER TABLE new_plugin_versions RENAME TO plugin_versions;
CREATE TRIGGER plugin_versions_immutable BEFORE UPDATE ON plugin_versions
  BEGIN SELECT RAISE(ABORT, 'plugin versions are immutable'); END;

CREATE TABLE issue_brainstorm_peers (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  peer INTEGER NOT NULL CHECK (peer BETWEEN 1 AND 20),
  model TEXT NOT NULL,
  reasoning_effort TEXT,
  credits REAL,
  usage_incomplete INTEGER NOT NULL CHECK (usage_incomplete IN (0,1)),
  PRIMARY KEY (board_id,peer)
) STRICT, WITHOUT ROWID;

CREATE TABLE issue_brainstorm_missing_context (
  board_id TEXT NOT NULL REFERENCES issue_brainstorms(id),
  ordinal INTEGER NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (board_id,ordinal)
) STRICT, WITHOUT ROWID;
INSERT INTO issue_brainstorm_peers (board_id, peer, model, reasoning_effort, credits, usage_incomplete)
  SELECT id,
    CASE json_type(member, '$.peer') WHEN 'integer' THEN member ->> '$.peer' END,
    CASE json_type(member, '$.model') WHEN 'text' THEN member ->> '$.model' END,
    CASE WHEN coalesce(json_type(member, '$.reasoningEffort'), 'null') IN ('null', 'text') THEN member ->> '$.reasoningEffort' ELSE x'' END,
    CASE WHEN coalesce(json_type(member, '$.credits'), 'null') IN ('null', 'integer', 'real') THEN member ->> '$.credits' ELSE x'' END,
    CASE coalesce(json_type(member, '$.usageIncomplete'), 'false') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END
  FROM (SELECT b.id, CASE e.type WHEN 'object' THEN e.value ELSE '{}' END AS member FROM issue_brainstorms b, json_each(b.roster) e);
INSERT INTO issue_brainstorm_missing_context (board_id, ordinal, source)
  SELECT b.id, e.key + 1, CASE e.type WHEN 'text' THEN e.value END
  FROM issue_brainstorms b, json_each(b.seed, '$.missingContext') e WHERE json_type(b.seed, '$.missingContext') = 'array'
  UNION ALL SELECT id, 1, NULL FROM issue_brainstorms WHERE json_type(seed, '$.missingContext') <> 'array';
UPDATE issue_brainstorms SET seed = json_remove(seed, '$.missingContext') WHERE json_type(seed, '$.missingContext') IS NOT NULL;
ALTER TABLE issue_brainstorms DROP COLUMN roster;
ALTER TABLE issue_brainstorms RENAME COLUMN seed TO seed_json;
ALTER TABLE issue_brainstorm_versions RENAME COLUMN candidate TO candidate_json;
ALTER TABLE issue_brainstorm_publications RENAME COLUMN result TO result_json;

CREATE TABLE new_repository_issue_updates (
  id TEXT NOT NULL PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES repo_connections(id) ON DELETE CASCADE,
  work_item_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  connection_generation INTEGER NOT NULL CHECK (connection_generation > 0),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'confirmed', 'uncertain', 'failed')),
  provider_ref TEXT CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
  result_json TEXT CHECK (result_json IS NULL OR (length(result_json) BETWEEN 1 AND 20000 AND json_valid(result_json))),
  problem_code TEXT CHECK (problem_code IS NULL OR length(problem_code) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (requester_id, request_id),
  CHECK ((state = 'confirmed') = (provider_ref IS NOT NULL AND result_json IS NOT NULL))
) STRICT;
INSERT INTO new_repository_issue_updates (id, requester_id, connection_id, work_item_key, request_id, request_hash, connection_generation,
    state, provider_ref, result_json, problem_code, created_at, updated_at)
  SELECT id, requester_id, connection_id, work_item_key, request_id, request_hash, connection_generation, state, provider_ref,
    CASE WHEN result_json IS NULL OR json_valid(result_json) THEN result_json ELSE x'' END, problem_code, created_at, updated_at
  FROM repository_issue_updates ORDER BY rowid;
DROP TABLE repository_issue_updates;
ALTER TABLE new_repository_issue_updates RENAME TO repository_issue_updates;

CREATE TABLE repository_sync_sources (
  sync_id TEXT NOT NULL REFERENCES repository_sync(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (sync_id, ordinal)
) STRICT, WITHOUT ROWID;
INSERT INTO repository_sync_sources (sync_id, ordinal, name, state)
  SELECT id, ordinal, CASE json_type(source, '$.name') WHEN 'text' THEN source ->> '$.name' END, CASE json_type(source, '$.state') WHEN 'text' THEN source ->> '$.state' END
  FROM (
    SELECT s.id, e.key + 1 AS ordinal, CASE e.type WHEN 'object' THEN e.value ELSE '{}' END AS source
    FROM repository_sync s, json_each(s.sources) e WHERE json_type(s.sources) = 'array'
    UNION ALL SELECT id, 1, '{}' FROM repository_sync WHERE json_type(sources) <> 'array'
  );
ALTER TABLE repository_sync DROP COLUMN sources;
ALTER TABLE repository_rows RENAME COLUMN payload TO payload_json;

ALTER TABLE work_item_metadata ADD COLUMN draft_enhanced_with_copilot INTEGER CHECK (draft_enhanced_with_copilot IN (0, 1));
ALTER TABLE work_item_metadata ADD COLUMN draft_visual_evidence_included INTEGER CHECK (
    draft_visual_evidence_included IN (0, 1) AND (draft_visual_evidence_included IS NULL) = (draft_enhanced_with_copilot IS NULL)
  );
UPDATE work_item_metadata SET
  draft_enhanced_with_copilot = CASE json_type(draft_meta_json, '$.enhancedWithCopilot') WHEN 'true' THEN 1 WHEN 'false' THEN 0 ELSE x'' END,
  draft_visual_evidence_included = CASE json_type(draft_meta_json, '$.visualEvidenceIncluded') WHEN 'true' THEN 1 WHEN 'false' THEN 0 ELSE x'' END
  WHERE draft_meta_json IS NOT NULL;
CREATE TABLE work_item_attachments (
  connection_id TEXT NOT NULL,
  work_item_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  repository_path TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (connection_id, work_item_key, ordinal),
  FOREIGN KEY (connection_id, work_item_key) REFERENCES work_item_metadata(connection_id, work_item_key) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
INSERT INTO work_item_attachments (connection_id, work_item_key, ordinal, repository_path, commit_sha, mime_type, display_name)
  SELECT connection_id, work_item_key, ordinal,
    CASE json_type(attachment, '$.repositoryPath') WHEN 'text' THEN attachment ->> '$.repositoryPath' END,
    CASE json_type(attachment, '$.commitSha') WHEN 'text' THEN attachment ->> '$.commitSha' END,
    CASE json_type(attachment, '$.mimeType') WHEN 'text' THEN attachment ->> '$.mimeType' END,
    CASE json_type(attachment, '$.displayName') WHEN 'text' THEN attachment ->> '$.displayName' END
  FROM (
    SELECT w.connection_id, w.work_item_key, e.key + 1 AS ordinal, CASE e.type WHEN 'object' THEN e.value ELSE '{}' END AS attachment
    FROM work_item_metadata w, json_each(w.attachments_json) e WHERE json_type(w.attachments_json) = 'array'
    UNION ALL SELECT connection_id, work_item_key, 1, '{}' FROM work_item_metadata WHERE json_type(attachments_json) <> 'array'
  );
ALTER TABLE work_item_metadata DROP COLUMN draft_meta_json;
ALTER TABLE work_item_metadata DROP COLUMN attachments_json;

ALTER TABLE local_git_operations RENAME COLUMN result TO result_json;

CREATE TABLE new_management_flows (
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
INSERT INTO new_management_flows (id, session_hash, state, host, binding, purpose, requester_id, intent_json, credential_ref, expires_at,
    next_poll, interval_ms)
  SELECT id, session_hash, state,
    CASE json_type(context, '$.host') WHEN 'text' THEN context ->> '$.host' END,
    CASE json_type(context, '$.binding') WHEN 'text' THEN context ->> '$.binding' END,
    CASE json_type(context, '$.purpose') WHEN 'text' THEN context ->> '$.purpose' END,
    CASE WHEN coalesce(json_type(context, '$.requesterId'), 'null') IN ('null', 'text') THEN context ->> '$.requesterId' ELSE x'' END,
    CASE json_type(context, '$.intent') WHEN 'object' THEN context -> '$.intent' END,
    credential_ref, expires_at, next_poll, interval_ms
  FROM management_flows ORDER BY rowid;
DROP TABLE management_flows;
ALTER TABLE new_management_flows RENAME TO management_flows;
CREATE UNIQUE INDEX management_one_active_flow ON management_flows (session_hash) WHERE state IN ('pending','ready');
CREATE INDEX management_poll_queue ON management_flows (state,next_poll);

-- Last, so that copying the rows above checks nothing. A confirmed write is final in every ledger, as in run_effects.
CREATE TRIGGER artifact_effects_confirmed_final BEFORE UPDATE ON artifact_effects
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER repository_issue_updates_confirmed_final BEFORE UPDATE ON repository_issue_updates
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER issue_brainstorm_publications_confirmed_final BEFORE UPDATE ON issue_brainstorm_publications
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER job_draft_publish_effects_confirmed_final BEFORE UPDATE ON job_draft_publish_effects
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER job_github_launch_effects_confirmed_final BEFORE UPDATE ON job_github_launch_effects
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
CREATE TRIGGER local_git_operations_confirmed_final BEFORE UPDATE ON local_git_operations
  WHEN OLD.state = 'confirmed' AND NEW.state <> 'confirmed'
  BEGIN SELECT RAISE(ABORT, 'a confirmed write is final'); END;
