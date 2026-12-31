# The database

Each installation keeps its application state in one SQLite file, `factory.sqlite`. This page explains
what is in it, which rules SQLite enforces and how to change it. A
[test](../../src/server/core/persistence/database-guide.test.ts) compares this page with the real
schema, so the lists below are complete.

How the data *behaves*, such as runs, brainstorms, the artifact branch and backups, is in the
[data model](data-model.md). The encrypted vault, `credentials.sqlite`, is a separate database with its own rules.

## How it fits together

- **The schema** is in [`schema/`](../../src/server/core/persistence/schema/), one SQL file per slice. These
  files are the only definition of every table, index, trigger and view.
- **A new database** is created from those files.
- **An existing database** is upgraded by [migrations](../../src/server/core/persistence/migrations.ts). A
  [test](../../src/server/core/persistence/migrations.test.ts) checks that both ways lead to the same schema. All pending
  migrations run in one transaction, so a failed upgrade changes nothing.
- **Statements** are plain SQL. Each store prepares its statements once, when it is created.
- **One server process** writes. Two operator commands, `setup-code` and `register-local-repo`, can
  write briefly while it runs.

The current version is **v65**. The oldest version that can be upgraded is v56.
Version 60 adds recovery aliases and a partial index for pending issue receipts. Re-entering an unchanged
submission after a reload can find its unresolved write without storing the draft body.
Version 61 adds receipts for standalone GitHub pull request writes and a unique index
that prevents overlapping pending writes for the same scoped source or pull request.
Version 62 adds repository information receipts. Version 63 adds local scope and binds new
receipts to it. Existing verified heads remain known for a rebuild but grant no approvals.
Version 64 adds local Information defaults, overrides, request receipts and a processing revision
on index receipts. A null revision keeps an unchanged v63 processing configuration usable.
Version 65 records the format of each new or reconfirmed folder approval so narrowing the
enabled formats can retire just the affected approvals without reading repository files.
Because older digests do not reveal the format, the upgrade clears approvals for each
connection, generation and repository key whose processing settings changed in v64.
Unchanged settings and query-only edits keep their approvals.

## Conventions

| Topic | Rule |
|---|---|
| Types | Every table is `STRICT`. |
| Time | `INTEGER` milliseconds since 1970. The code supplies the value, because tests control the clock. |
| Yes or no | `INTEGER NOT NULL CHECK (x IN (0, 1))` |
| Fixed choices | `TEXT` with a `CHECK` list |
| Order | An explicit column. Never SQLite's `rowid`: `VACUUM` may renumber it. |
| References | A foreign key within the slice. If rows of the parent can be deleted, an index on the child's column. |
| Inserts | Always name the columns. |
| JSON | Only for whole documents, in a column that ends in `_json`, with a `json_valid` check and a reason [below](#json-columns). Lists get a table with an `ordinal` that starts at 1. |

Tests enforce [types, JSON checks and repeated indexes](../../src/server/core/persistence/schema-rules.test.ts).
[Another one](../../src/server/core/composition/statements.test.ts) checks every statement the server prepares. It
must match the schema, name its columns and not read a whole large table. An index that no statement uses fails too.

## Tables

"Kept" means that nothing deletes the row.

### Identity

[Schema](../../src/server/core/persistence/schema/identity.sql) · [Code](../../src/server/slices/identity/)

| Table | What it holds | Kept until |
|---|---|---|
| `users` | The owner. Everything else refers to this row. | Kept |
| `identities` | Accounts at a provider that belong to a user | Kept |
| `delegated_grants` | What an account allows: sign-in, repository access or Copilot. The tokens are in the vault. | Kept. A replaced or revoked grant is marked. |
| `copilot_defaults` | The Copilot account that new work uses | The owner chooses another |
| `portal_sessions` | Signed-in and setup browser sessions, by hash | Sign-out or expiry |
| `oauth_intents` | A sign-in redirect that has not returned yet | Used, or expired |
| `identity_grant_bindings` | The app registration and account that a grant was proven for | Kept |
| `identity_linked_flows` | A device sign-in for a connector profile | 15 minutes after it expires |
| `identity_retired_credentials` | Vault entries waiting to be deleted | The vault confirms the deletion |
| `repositories` | A repository at its provider | Kept |
| `repo_connections` | A user's connection to a repository. A disconnect or reconnect raises its generation. | Kept. A retired one is marked. |
| `connection_access` | The grant behind a connection and when it was last verified | Kept |

### Settings

[Schema](../../src/server/core/persistence/schema/settings.sql) · [Code](../../src/server/slices/settings/)

| Table | What it holds | Kept until |
|---|---|---|
| `management_owner` | The one account that owns this installation | Kept |
| `management_pairing`, `management_claims`, `management_pair_attempts` | The setup code, the browsers that entered it and a limit on attempts | Setup finishes, or expiry |
| `management_flows` | A device sign-in or connection in progress | 15 minutes after it expires |
| `management_flow_admission` | How many sign-ins started in this minute | Overwritten |
| `management_settings` | The owner's settings, with a version that detects conflicting edits | Kept |
| `management_audit` | Who changed what, without any content | Kept |
| `factory_instance` | This installation's ID and device name | Kept |

### Repositories

[Schema](../../src/server/core/persistence/schema/repositories.sql) · [Code](../../src/server/slices/repositories/)

| Table | What it holds | Kept until |
|---|---|---|
| `repository_sources` | When the issues and pull requests of a connection were last read | Kept |
| `repository_rows` | Issues and pull requests as the provider returned them | The next Sync replaces them |
| `repository_sync`, `repository_sync_sources` | Sync requests, and what each one found. Only one can be in progress for each connection generation. | Kept |

### Repository information

[Schema](../../src/server/core/persistence/schema/repository-information.sql) · [Code](../../src/server/slices/repository-information/)

| Table | What it holds | Kept until |
|---|---|---|
| `repository_information_operations` | Index publication receipts and locally verified information heads, scoped to one connection generation. No document text. | The connection is deleted |
| `repository_information_scope` | Local approvals by connection generation, repository key, source ref, policy and exact folder/format digest, with the format ID when known. | Replaced by owner confirmation, narrowed by settings or cleared on disconnect |
| `repository_information_defaults` | Versioned factory Information settings. An absent row selects the release defaults. | Replaced by an owner save |
| `repository_information_configuration` | Sparse overrides and separate processing and query revisions by connection generation and repository key. | Cleared on disconnect or replacement |
| `repository_information_requests` | Fingerprint and outcome of a settings save or pack command. No URLs, paths or file contents. | Retained for replay protection |

### Connectors

[Schema](../../src/server/core/persistence/schema/repo-connectors.sql) · [Code](../../src/server/slices/repo-connectors/)

| Table | What it holds | Kept until |
|---|---|---|
| `connector_profiles` | Versions of a provider's address and app registration | Kept |
| `repo_connector_bindings` | The exact profile, grant and account behind each connection generation | Kept |
| `local_git_selections` | A local folder offered for connection | Used, or 10 minutes |
| `local_git_bindings` | The folder, branch and last commit of a Classic Git connection | Kept |
| `local_git_operations` | A local Git write, recorded before it happens. Only one can be prepared for each repository. | Kept |
| `pull_request_writes` | Standalone GitHub commands by owner and request ID. The scope binds the connection, repository, target and generation. One pending write per scoped source or PR. The action, subject, reviewed tips, edit digest and marker support read-only reconciliation without storing drafts. | Kept until its connection or owner is deleted |

### Issues

[Schema](../../src/server/core/persistence/schema/issues.sql) · [Code](../../src/server/slices/issues/)

| Table | What it holds | Kept until |
|---|---|---|
| `repository_issue_updates` | GitHub composer creates (`work_item_key` starts with `create:`), edits, closes and reopens. On restart only undispatched creates (`dispatched=0`) can retry without reconciliation. | Kept |
| `issue_creation_aliases` | A new request ID submitted after a reload refers to the original unresolved creation | Deleted with its receipt |
| `issue_brainstorms`, `issue_brainstorm_peers` | A private discussion: its state, its idea, and its peers with the credits they used | Kept. The private text goes 30 days after publication. |
| `issue_brainstorm_posts`, `issue_brainstorm_rounds`, `issue_brainstorm_steps`, `issue_brainstorm_versions`, `issue_brainstorm_votes`, `issue_brainstorm_missing_context` | What was said, checkpoints of each round, drafts with their votes, and which parts of the repository could not be read | 30 days after publication |
| `issue_brainstorm_requests` | Commands already carried out, so that a repeated one does nothing | Kept |
| `issue_brainstorm_publications` | The one issue a discussion may create | Kept |

### Artifacts

[Schema](../../src/server/core/persistence/schema/artifacts.sql) · [Code](../../src/server/slices/artifacts/)

| Table | What it holds | Kept until |
|---|---|---|
| `artifact_branches` | The artifact branch of a connection and its last verified commit | Kept |
| `artifact_ownership_holds` | Files whose ownership is disputed. They block writes to the branch. | The dispute is verified as resolved |
| `artifact_effects` | Writes to the branch, recorded before they are sent | Kept |
| `attachment_batches` | Images uploaded for one issue | Kept |
| `work_item_metadata`, `work_item_attachments` | Where an issue came from, and its attachments | Kept |
| `synced_artifact_blobs` | Files of the branch that were already read | Kept |
| `artifact_metadata_outbox` | Changes waiting to be published | Published |

### Runs

[Schema](../../src/server/core/persistence/schema/runs.sql) · [Code](../../src/server/slices/runs/store/)

| Table | What it holds | Kept until |
|---|---|---|
| `run_defaults` | The models and runtime that new runs start with | Kept |
| `runs` | One run: its issue, models, state, owner device and snapshot version | Kept |
| `run_plan_revisions` | Each plan and the owner's decision. Only one can be approved. | Kept |
| `run_pieces` | The pieces of the approved plan and their progress | Kept |
| `run_piece_checks`, `run_piece_dependencies`, `run_piece_closed_pulls` | What a piece must achieve, the pieces it waits for and the pull requests it gave up. A dependency can name a missing piece, because another installation can publish one. | Kept |
| `run_sessions` | Agent sessions. Only one can be active for each role. | Kept |
| `run_review_rounds` | Reviews of a piece and their verdicts | Kept |
| `run_conflict_stages`, `run_conflict_attempts` | Merge conflicts and the attempts to solve them | Kept |
| `run_requests` | Commands already carried out, so that a repeated one does nothing | Kept |
| `run_takeover_intents` | A takeover from another installation that has not finished | It finishes or is abandoned |
| `run_effects` | Writes to GitHub, recorded before they are sent | Kept |
| `run_activity` | The short timeline of a run. It is published in snapshots. | Kept |
| `run_activity_events` | The full log of a run | Debug and trace events: 30 days after the run ends |
| `run_cost_checkpoints` | Measured credits by session and stage | Kept |
| `run_workspaces` | The local clone of a factory-managed run | Kept. The folder is deleted. |
| `run_local_turns` | One turn of a local agent: its result, errors and counts | Kept |
| `run_local_turn_statuses`, `run_local_turn_assets` | The last 32 status changes of a turn, and the names of its skills and scripts | Kept |
| `run_local_history` | The exact published records of a Classic Git run | Kept |

When another installation publishes a newer snapshot of a mirrored run, its rows are replaced.

### Jobs

[Schema](../../src/server/core/persistence/schema/jobs.sql) · [Code](../../src/server/slices/jobs/store/)

| Table | What it holds | Kept until |
|---|---|---|
| `job_instance_meta` | The ID this installation uses in job files | Kept |
| `job_branch_sync` | The last commit whose job files were read | Kept |
| `job_records`, `job_versions`, `job_runs` | A copy of the job files on the artifact branch. The files hold times as ISO text. | The file disappears from the branch |
| `job_run_drafts`, `job_run_draft_labels` | Issues and pull requests that a job run proposes, with their labels | As above |
| `job_draft_publish_effects`, `job_github_launch_effects` | Issues created for a job, recorded before they are sent | Kept |
| `job_pending_completions` | Finished job runs waiting to be written to the branch | Written |

### Skills, agents, plugins and MCP servers

[Skills](../../src/server/core/persistence/schema/skills.sql) · [Agents](../../src/server/core/persistence/schema/agents.sql) ·
[Plugins](../../src/server/core/persistence/schema/plugins.sql) · [MCP servers](../../src/server/core/persistence/schema/mcp-servers.sql)

| Table | What it holds | Kept until |
|---|---|---|
| `skills`, `skill_versions`, `skill_files` | A skill, its versions and their files | The owner deletes the skill |
| `agents`, `agent_versions` | An agent and its versions | The owner deletes the agent |
| `agent_version_skills`, `agent_version_tools` | The skills and tools that a version of an agent names | As above |
| `plugins`, `plugin_versions`, `plugin_files` | A plugin, its versions and their files | The owner deletes the plugin |
| `mcp_servers`, `mcp_server_versions` | An MCP server definition and its versions | The owner deletes the server or its plugin |
| `mcp_server_secrets` | Which vault entry holds a secret, and the address it was confirmed for | As above, or the secret is removed |
| `mcp_tool_listings` | The tools a server listed, and whether the owner accepted them. The last one inserted is the latest. | As above |

## JSON columns

| Column | Why it is JSON |
|---|---|
| `run_plan_revisions.plan_json`, `run_review_rounds.verdict_json` | Versioned documents that are also published |
| `run_activity_events.payload_json` | Dozens of kinds of event, each with its own fields |
| `repository_rows.payload_json` | A copy of the provider's response, replaced as a whole |
| `repository_information_defaults.settings_json`, `repository_information_configuration.override_json` | Checked policy documents read and replaced as a whole; sparse fields distinguish inheritance from explicit choices |
| `job_pending_completions.run_doc_json` | A document waiting to be published |
| `mcp_server_versions.settings_json`, `mcp_server_versions.declared_tools_json` | The shape depends on the transport. Compared as a whole. |
| `mcp_tool_listings.tools_json` | Contains the server's own JSON Schemas |
| `issue_brainstorms.seed_json`, `issue_brainstorm_versions.candidate_json` | Private drafts |
| `issue_brainstorm_publications.result_json`, `repository_issue_updates.result_json`, `local_git_operations.result_json` | Receipts, returned as they were saved |
| `oauth_intents.intent_json`, `identity_linked_flows.intent_json`, `management_flows.intent_json` | Sign-in state that lives for minutes |

`run_local_history.bytes` also holds JSON, but as a blob: its exact bytes are part of a digest.

## Generated columns

SQLite computes these from the row, so they can't disagree with it. They are not stored. Statements that read whole
documents name their columns, because `SELECT *` would compute these too.

| Column | Why it exists |
|---|---|
| `runs.terminal` | Whether the run has finished. Queries and indexes use it instead of repeating the four states. |
| `run_plan_revisions.schema_version`, `run_review_rounds.schema_version`, `run_review_rounds.has_criteria_checks` | Find plans and verdicts in an old format |
| `run_activity_events.tool_name` | Count what a tool reported |

## Triggers and views

| Name | What it does |
|---|---|
| `skill_versions_immutable`, `skill_files_immutable`, `agent_versions_immutable`, `agent_version_skills_immutable`, `agent_version_tools_immutable`, `plugin_versions_immutable`, `plugin_files_immutable`, `mcp_server_versions_immutable` | Refuse to edit a saved version. A change is always a new version. |
| `artifact_effects_confirmed_final`, `issue_brainstorm_publications_confirmed_final`, `job_draft_publish_effects_confirmed_final`, `job_github_launch_effects_confirmed_final`, `local_git_operations_confirmed_final`, `pull_request_writes_confirmed_final`, `repository_information_operations_confirmed_final`, `repository_issue_updates_confirmed_final`, `run_effects_confirmed_final` | Refuse an update that takes a confirmed write to another state, so that nothing sends it again. A [test](../../src/server/core/persistence/ledgers.test.ts) finds a ledger without this rule. |
| `snapshot_<table>_insert`, `snapshot_<table>_update`, `snapshot_<table>_delete` | Mark a run of this installation as changed, so that its snapshot is published again: they raise the snapshot version. A time alone is no change. On `run_plan_revisions`, `run_pieces`, `run_piece_checks`, `run_piece_dependencies`, `run_piece_closed_pulls`, `run_sessions`, `run_review_rounds`, `run_cost_checkpoints`, `run_conflict_stages`, `run_conflict_attempts`, `run_effects` and `run_activity`. |
| `current_connections` | Connections that new work may use: neither retired nor being removed |
| `repository_information_scope_retired` | Remove local index approvals when removal starts, a connection retires or its generation changes. |
| `repository_information_configuration_retired` | Retire settings on removal or binding replacement and clear approvals on identity or repository replacement. |
| `repository_information_requests_confirmed_final` | Prevent a confirmed settings or pack request from being reopened. |

A statement that changes `runs` itself raises the version itself. Queueing the publication stays in the code.

Use a trigger only for a rule that must always hold. What a run does next is decided in the
[engine](../../src/server/slices/runs/engine/engine.ts). A view needs at least two callers.

## Settings and upkeep

[`openDatabase`](../../src/server/core/persistence/open.ts) sets these for every connection to `factory.sqlite`:

| Setting | Reason |
|---|---|
| `journal_mode = WAL` | Reading and writing don't wait for each other. |
| `synchronous = FULL` | A saved change survives a power cut. This matters most for the record that a GitHub write is about to start. |
| `foreign_keys = ON` | References are checked. |
| `auto_vacuum = INCREMENTAL` | Free space can be returned in small steps. Set once, when the file is created. |
| `trusted_schema = OFF` | The schema can't call unsafe functions. |
| `temp_store = MEMORY` | Temporary results never reach the disk. |
| `journal_size_limit` = 64 MB | The write-ahead log shrinks again after a burst. |

[Upkeep](../../src/server/core/persistence/upkeep.ts) runs by itself:

- at startup, it refreshes the statistics that SQLite uses to choose indexes. If the file was created
  without incremental vacuum, it is first rewritten once. A file with more than 256 MB of data is left as it
  is, because the desktop app waits only 60 seconds for a start without an upgrade;
- every six hours and at shutdown, it refreshes statistics that are out of date;
- after each hourly cleanup of activity events, it returns up to 4 MB of free space to the disk.

If another process is writing, upkeep gives up after a quarter of a second and tries again later. A failure logs
the warning `DATABASE_UPKEEP_FAILED` with a reason, and never stops the server.

## Change the schema

1. **Change the slice's file in `schema/`.** Put a new column after the last one and before the table's own
   constraints, where `ALTER TABLE` also puts it.
2. **Add a migration** that brings an existing database to the same result, in
   `src/server/core/persistence/migrations/`. Name it `YYYYMMDDHHMMSS-<slice>-<what>.sql` and register the next
   version in [`migrations.ts`](../../src/server/core/persistence/migrations.ts). Registration order counts, not the file name.
   - To add a column or an index, use `ALTER TABLE … ADD COLUMN` or `CREATE INDEX`.
   - To change a column or a constraint, rebuild the table: create `new_<table>`, copy the rows with named columns,
     drop the old table, rename the new one, then create its indexes and triggers. Foreign keys are off while
     migrations run, and are checked after each one.
   - To add a published column to a table of a run, also add it to that table's `snapshot_…_update` trigger. A
     [test](../../src/server/slices/runs/store/snapshot-triggers.test.ts) fails until you do, or until you list it as unpublished.
   - To move values out of JSON, check their JSON type. A `TEXT` column turns the number 5 into `'5'` instead of refusing it.
3. **Never edit a merged migration.**
4. **Name the owner** of a new table or view in `tables` of the slice's `fence.json`, and update this page if you
   added a table, JSON column, trigger or view.
5. **Run the tests:** `npx vitest run src/server/core/persistence src/server/core/composition/statements.test.ts`.
   They start from a [frozen v56 database](../../src/server/core/persistence/fixtures/v56.sql) with rows in every table.

If data breaks a new rule, the whole upgrade is rolled back and startup reports
[`UPGRADE_BLOCKED`](../operations.md#upgrade-or-roll-back) with the name of the table.

## Rehearse an upgrade on real data

Do this before merging a migration that moves data.

1. Copy the database with `backup()` from better-sqlite3 into a new temporary folder. Open the original with
   `{ readonly: true, fileMustExist: true }`. Never copy the vault.
2. Upgrade the copy. Then check `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.
3. Compare what the server reads before and after. Print only counts, digests and times, never content.
4. Close the copy and delete the folder.
