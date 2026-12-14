# Data model

**Status:** Proposed for review, 29 November 2026. Decided by [ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) (proposed).

## How to use this document

Every table the factory has or plans, by owner module, with its key columns, source, status and retention. Read it before writing a migration or a query: only the owner module writes a table, and a migration touches only its module's tables (ADR 0021 rules 12 and 13). Specs own their tables' details; this page decides ownership and retention. [E1](diagrams/e1-data-model.md) draws the core tables.

**Status:** *built* is on `main` (d690a20); *PR #22*, *PR #23* are in their migrations; *proposed* comes from a Wave 2 or 3 record. The schema inventory of those commits confirms built and PR columns; proposed ones are as their record lists them; † marks a column neither confirms. **Source:** `001` to `010` are `main`'s migrations; *vault* is `src/server/identity/credentials.ts`. **Retention:** *kept* means never deleted automatically; values are tunable, never zero (ADR 0021 rule 17).

## Files in the data directory

| Path | Holds | Owner | Backed up |
|---|---|---|---|
| `factory.sqlite`, `-wal`, `-shm` | Every table below except the vault's | Each table's module; file: `persistence` | Before migrations (ADR 0021); by the operator (ADR 0004) |
| `credentials.sqlite` | The vault: 2 tables | `identity` | As a pair with `factory.sqlite` |
| `.factory-instance.sqlite` | The instance lock, no tables | `persistence` | No |
| `desktop-instance.lock` | The desktop supervisor's single-instance claim | `runtimes.desktop-supervisor` | No |
| `desktop-storage.json` | Port-independent desktop portal preferences and local jobs (`factory.*` keys) | `runtimes.desktop-shell` | Optional |
| `desktop-vault-key.lock` | Cross-process publication lock for vault-key creation/loading | `identity.vault-key` | No |
| `desktop-vault.key.dpapi` (Windows) | DPAPI-protected 32-byte desktop vault key | `identity.vault-key` | Separately, with the desktop data directory |
| `management-vault.key` (hosted) | The vault key (desktop: Secret Service, DPAPI, or Keychain) | `identity` | Separately, escrowed (ADR 0004) |
| `backups/<YYYYMMDDHHMMSS>/` | Pre-migration pairs, the last 3; never the key | `persistence` | It is one |
| `workspaces/<run-id>/` | Factory-managed local Git clones ([ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md), supersedes ADR 0013) | `runs` (`factory-managed`) | No |
| Local MCP server directories | One per server process (ADR 0017 rule 10, proposed); the path is ADR 0023's | `mcp-gateway` | No |

On Unix desktop, the data directory is created with mode `0700` and the supervisor sets umask `077` in the child before exec'ing Node, so databases, WAL files and publication locks are owner-only. The lock files are process coordination records and are not data backups.

## Tables by owner module

### `persistence`

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `schema_migrations` | One row per applied migration | `name` PK (file name without `.sql`), `sha256`, `applied_at`, `factory_version` | ADR 0021 | proposed | Kept |

### `identity`

[ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed): one owner grant, a BYOC grant per runner, an organization grant per Azure DevOps organization, no legacy mode; column changes in the [identity spec](../superpowers/specs/2026-11-29-identity-and-tokens-design.md). Device flows belong here (overview, §6) despite their `management_` prefix.

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `users` | The local user: the owner's row (ADR 0011) | `id` PK | 001 | built | Kept |
| `identities` | A GitHub or Azure DevOps account of the user; nullable `login` captures the GitHub handle for owner-scoped artifact branch aliases | `id` PK, `user_id`, `login`; UK `(provider, issuer, subject)` | 001, 002, `20261209170000-identity-login` | built | Kept |
| `portal_sessions` | Browser sessions: hash, CSRF token, expiry; gains `created_at`, `last_seen_at`, `absolute_expires_at` | `session_hash` PK, `user_id`, `identity_id`, `expires_at` | 002, identity spec | built; columns proposed | Deleted after `expires_at` |
| `delegated_grants` | GitHub grants, tokens in the vault; `purpose` (`portal`, `repository`, `copilot`) becomes `kind` (`owner`, `runner`) with `runner_id`, `state` | `id` PK, `user_id`, `identity_id`, `host_id`, `credential_ref`, `revoked_at`, `superseded_by` | 002, identity spec | built; change proposed | Kept; no vault entry once revoked or retired |
| `azure_devops_grants` | One organization grant per Azure DevOps organization; `state` `active`, `needs_renewal`, `revoked` | `id`, `organization`, `tenant_id`, `entra_object_id`, `credential_ref`, `state` | [Connectors spec](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) | proposed | Kept until the owner deletes it |
| `management_flows`, `management_flow_admission` | Device flows (GitHub, then Entra and renewals), one pending or ready per session; their rate window | `id` PK, `session_hash`, `state`, `credential_ref`, `next_poll` | 005, identity spec | built | Ended flows: 1 day (proposed) |
| `credential_issuances` | Every token issued outside the server process, or refused; never the token | `id`, `connection_id`, `purpose`, `run_id`, `lease_id`, `outcome` | Connectors spec, identity spec | proposed | 90 days (proposed) |
| `oauth_intents`, `legacy_portal_claims`, `copilot_defaults` | Legacy OAuth intents, legacy claims, the default account for Copilot | `state_hash`; `identity_id`; `user_id` | 002 | built; dropped (ADR 0022) | — |
| `credential_entries` (vault) | One AES-256-GCM value; its AAD binds the reference and its binding | `id` PK (the `credential_ref`), `nonce`, `tag`, `ciphertext` | vault | built | Deleted with the row that refers to it |
| `vault_marker` (vault) | Salt and HMAC that detect a wrong key | `id` = 1 | vault | built | Kept |

### `management`

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `management_owner` | Singleton: the owner's host, subject, App registration | `singleton` = 1 | 004 | built | Kept |
| `management_pairing` | Singleton: the setup code's digest and expiry | `singleton`, `digest` UK | 004 | built | Replaced by each code |
| `management_claims` | Sessions holding a setup claim | `session_hash` PK, `expires_at` | 004 | built | Deleted after `expires_at` |
| `management_pair_attempts` | Singleton: the setup codes' rate window | `singleton` | 004 | built | Kept |
| `management_settings` | Singleton: instance settings with a `version`; `repository_enabled` and PR #22's `team_runs` go (ADR 0011) | `singleton`, `version` | 005, PR #22 | built; change proposed | Kept |
| `management_audit` | Owner actions; PR #23 adds `object_type`, `object_id`, `object_version` | `id` INTEGER PK, `actor`, `action`, `occurred_at` | 005, PR #23 | built | 1 year |
| `factory_instance` | Singleton: persistent device identity (`instance_id` UUID and owner-editable `device_label`) used to attribute Factory-created work items and cross-device run ownership | `singleton` = 1, `instance_id`, `device_label`, `created_at`, `updated_at` | `20261211120000-management-factory-instance` | built | Kept |

### `connectors` (today `repositories`)

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `repositories` | A platform repository the instance knows | `id` PK; UK `(provider, canonical_host, provider_scope, provider_repo_id)` | 001, 002 | built | Kept |
| `repo_connections` | The owner's connection to a repository, with a `generation`; ADR 0015 adds `azure_devops_grant_id`, `sync_area_path`, `piece_work_item_type` | `id` PK, `repo_id`, `user_id`, `identity_id`, `retired_at` | 001, connectors spec | built; columns proposed | Kept; retired rows stay as tombstones |
| `connection_access` | When access to a connection was verified or denied; `grant_id` and `purpose` go (identity spec) | `connection_id` PK, `generation`, `access_verified_at`, `denied_at` | 002 | built; change proposed | With its connection |
| `repo_snapshots` | A JSON snapshot per connection and kind | PK `(connection_id, kind)` | 001 | built; use not confirmed | Replaced by each sync |
| `repository_sources` | Sync state per source: generation, revision, failure | PK `(connection_id, source)` | 003 | built; `metadata` source proposed (ADR 0015) | Replaced by each sync |
| `repository_rows` | Synced rows per source and view; gains a stable `item_key` (events spec) so a poll updates one row | PK `(connection_id, source, view_state, ordinal)`; UK `(connection_id, source, item_key)` proposed | 003 | built; key proposed | Updated by each sync and poll |
| `repository_sync` | Sync operations and their receipts (including `provision_artifact_branch` for explicit owner Sync intent) | `id` PK, `connection_id`, `generation`, `state`, `provision_artifact_branch` | 003, `20261209170100-repositories-artifact-branch-store` | built | 30 days after it ends (proposed) |
| `artifact_branches` | Per-connection binding and health state for the owner-scoped orphan artifact branch (`software-factory-artifacts-<owner-alias>`) | `connection_id` PK, `user_id`, `host`, `owner_alias`, `branch_name`, `manifest_version`, `state`, `reason_code`, `root_commit_sha`, `last_factory_commit_sha`, `observed_head_sha`, `etag`, `last_verified_at` | `20261209170100-repositories-artifact-branch-store`, issue #91 | built | With its connection |
| `artifact_effects` | Idempotent receipt and bounded reconciliation evidence for artifact-branch provisioning (`init_branch`) and namespace writes (`put_artifact`); payload bytes remain in the target repository | `id` PK, UK `(user_id, connection_id, scope_id, operation, request_id)`, `namespace`, `branch_name`, `repository_path`, `content_digest`, `state`, `attempts`, `blob_sha`, `commit_sha`, `reference_url` | `20261209170100-repositories-artifact-branch-store`, issue #91 | built | Kept as receipt history |
| `attachment_batches` | Persisted owner/connection-bound composer batch lifecycle (`active`, `publishing`, `published`, `abandoned`) preventing reuse of receipts after publication or abandonment while preserving uncertain-publication recovery | PK `(user_id, connection_id, batch_id)`, `state`, `issue_url`, `created_at`, `updated_at` | `20261209170100-repositories-artifact-branch-store`, issue #91 | built | Kept as receipt history |
| `work_item_metadata` | Cross-device provenance for work items created in Software Factory (`work-items/<key>.json`), recording origin, creating device identity, draft metadata, attachments and last hydrated `remote_blob_sha` | PK `(connection_id, work_item_key)`, `user_id`, `repo_id`, `created_in_factory`, `origin`, `issue_url`, `title`, `created_by_device_id`, `created_by_device_name`, `draft_meta_json`, `attachments_json`, `remote_blob_sha` | `20261211120100-repositories-branch-metadata-sync` | built | With its connection |
| `synced_artifact_blobs` | Delta-hydration watermark mapping each synced metadata file path (`work-items/<key>.json`, `runs/<run-id>.json`) to its last hydrated git `blob_sha` and `commit_sha` | PK `(connection_id, repository_path)`, `blob_sha`, `commit_sha`, `synced_at` | `20261211120100-repositories-branch-metadata-sync` | built | With its connection |
| `artifact_metadata_outbox` | Overwrite-idempotent coalesced queue for publishing `work-items/` and `runs/` metadata batches via GitHub-signed GraphQL `createCommitOnBranch` without blocking `artifact_effects` | PK `(connection_id, entity_kind, entity_key)`, `user_id`, `repository_path`, `target_version`, `attempts`, `last_error_code`, `next_attempt_at`, `updated_at` | `20261211120100-repositories-branch-metadata-sync` | built | Deleted when published |

`artifact_branches` binds each connection to one owner-scoped orphan branch
(`software-factory-artifacts-<owner-alias>`) derived from the owner's portal
identity (`identities.login`), tracking `state` (`pending`, `provisioning`,
`ready`, `drifted`, `unavailable`, `needs_recovery`), deterministic
`reason_code` values (`MISSING_WRITE_PERMISSION`, `EMPTY_REPOSITORY`,
`RULESET_BLOCKED`, `PLATFORM_UNSUPPORTED`, `EXTERNAL_COMMITS_DETECTED`,
`FOREIGN_BRANCH_CONTENT`, `BRANCH_DELETED`, `OWNER_ALIAS_UNAVAILABLE`,
`PROVISIONING_UNCERTAIN`), commit SHAs (`root_commit_sha`,
`last_factory_commit_sha`, `observed_head_sha`, `last_hydrated_commit_sha`)
and conditional-read `etag` (ADR 0020). `last_hydrated_commit_sha` advances
only after all tree/blob reads succeed for that commit so transient hydration
failures are retried on subsequent unchanged-ref polls and pre-write ownership
checks.

For `artifact_effects`, `operation` is `init_branch` (`namespace = 'manifest'`,
`repository_path = 'manifest.json'`) or `put_artifact` (`namespace` in
`attachments`, `jobs` or `workers`, with POSIX path validation). Bounded
evidence distinguishes a rejected write (`path_absent`) from an unknown
provider outcome (`provider_unavailable`) and retains candidate blob/commit
SHAs before verification (`path_confirmed`). Only a rejected write with an
observed absent path can be released for retry; unknown writes stay
`uncertain`. Candidate commits are verified independently of branch head
movement. Receipts transition through `reserved`, `in_flight`, `confirmed`,
`uncertain`, `failed` and `abandoned` (with `artifact_effects_unsettled`
indexing `in_flight`/`uncertain` rows per connection), and retries are bounded
to three attempts. In Phase 1, work-item screenshots are limited to 10 MiB
each and 10 per upload batch (`scope_id = batchId`) and stored under
`attachments/<uuid>.<ext>` on `software-factory-artifacts-<owner-alias>`, not
in SQLite. Confirmed but unreferenced uploads remain as orphans on that branch;
no automatic deletion or history rewrite is attempted.

Cross-device metadata sync (`20261211120100-repositories-branch-metadata-sync`)
extends `manifest.json` to schema v2 (accepting v1 branches and upgrading them
atomically on the first metadata write) with `work-items/<key>.json` and
`runs/<run-id>.json`. Background metadata writes flush from
`artifact_metadata_outbox` (indexed by `artifact_metadata_outbox_due`) via
coalesced GitHub-signed GraphQL `createCommitOnBranch` mutations so transient
metadata delays never block screenshot uploads or `acknowledgeDrift` in
`artifact_effects`. Delta hydration diffs the remote Git tree against
`synced_artifact_blobs` so unchanged metadata files are never re-fetched, and
hydrates Factory-created work-item provenance into `work_item_metadata`.

Work item JSON payloads in `repository_rows` may include a nullable
`closeReason` (`completed`, `not_planned` or `reopened`). The lifecycle
`state` remains `open` or `closed`; Sync indexes each row under exactly one
`view_state`: open, archived for closed `not_planned`, or closed for all other
closed rows. Legacy payloads without a reason stay in Closed until a later
Sync supplies one. This optional payload metadata and the existing text view
index require no schema migration ([issue #85 ADR](../plans/issue-85/adr.md),
proposed).

### `events`

Columns from the [events spec](../superpowers/specs/2026-11-29-events-and-live-updates-design.md) (ADR 0020).

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `change_notices` | Factory-wide notices, ids growing in commit order; ids, keys, codes and counts only | `id` INTEGER PK, `at`, `kind`, `data_json` (2 KB at most) | Events spec | proposed | 7 days (ADR 0020) |
| `poll_cursors` | Per connection and resource: ETag or watermark, schedule, failures | PK `(connection_id, resource)`, `generation`, `etag`, `watermark`, `next_poll_at` | Events spec | proposed | With its connection |

### `runs`

[ADR 0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) re-cuts PR #22's tables (columns in the [run engine spec](../superpowers/specs/2026-11-29-run-engine-design.md)); ADR 0019 refines pieces. Terminal runs are kept as read-only history; *Run* below means "as long as its run".

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `runs` | One run: one work item, one runtime; GitHub runs retain the last observed pull-request draft state independently of run readiness; cross-device sync tracks ownership, mirror mode, dirty/synced snapshot versions and legacy backfill redaction | `id` PK, `user_id`, `connection_id`, `work_item_key`, `runtime`, `state`, `resume_state`, `phase`, `runner_id`, `limits_json`, `next_advance_at`, `pull_draft`, nullable `merger_effort` (1–32 characters), nullable `custom_instructions` (at most 4,000 characters), `sync_mode` (`owned` or `mirrored`), `owner_device_id`, `owner_device_name`, `ownership_epoch`, `snapshot_version`, `synced_snapshot_version`, `legacy_free_text_redacted`, `remote_blob_sha`; UK `(user_id, start_request_id)` | PR #22, PR #65, run engine spec, `20261204184200`, `20261211120200-runs-cross-device-ownership`, `20261211130000-runs-factory-managed-local` | PR #22; re-cut; cross-device built | Kept |
| `run_requests` | Receipts of owner operations (`start`, `plan_decision`, `action`, `stop`, `takeover`) | PK `(requester_id, request_id)` (proposed UK `(run_id, request_id)`), `kind` (`start`, `plan_decision`, `action`, `stop`, `takeover`), `fingerprint`, `run_id`, `operation_id`, `created_at` | PR #22, run engine spec, `20261211120200-runs-cross-device-ownership` | PR #22; re-cut; `takeover` built | Run |
| `run_takeover_intents` | Pre-dispatch durable takeover intent persisted before committing `runs/<run-id>.json` so lost responses or crashes reconcile to local ownership without a second epoch bump | `run_id` PK, `requester_id`, `request_id`, `fingerprint`, `expected_epoch`, `target_epoch`, `expected_blob_sha`, `target_blob_sha`, `copilot_account_id`, `connection_generation`, `intent`, `clear_guidance`, `factory_managed_transfer` | `20261211120200-runs-cross-device-ownership` | built | Deleted when reconciled or superseded |
| `run_messages` | Questions, answers, steer, plan feedback; bounded | `id`, `run_id`, `kind`, `question_id`, `text` | Run engine spec | proposed | Run |
| `run_events` | The run's event stream; append-only | `id`, UK `(run_id, seq)`, `kind`, `phase`, `session_id`, `source`, `data_json` | Contract spec, ADR 0020 | proposed | Run; `session.progress` compacted 30 days after it ends |
| `run_effects` | The effect ledger, for runs and drafts; `kind` includes `push_branch`, `create_pull` and `update_pull_body` for Factory-managed git/PR writes (`20261211130000-runs-factory-managed-local.sql`) | `id` PK, `run_id` or `draft_id`; UK `(run_id, kind, subject)`, `(draft_id, kind, subject)`; `state`, `provider_ref` (`platform_ref` in re-cut) | PR #22, run engine spec, `20261211130000-runs-factory-managed-local.sql` (ADR 0030) | built; re-cut proposed | Run, or draft |
| `run_workspaces` | Per-run Factory-managed local Git workspace binding (`factory/issue-<N>-<8-char-runId>`), SHAs, lifecycle state (`provisioning`, `ready`, `busy`, `retained`, `cleaned`) and 24-hour retention expiry | `run_id` PK (FK `runs`), `branch_name`, `workspace_path`, `base_sha`, `head_sha`, `pushed_sha`, `state`, `retain_until`, `created_at`, `updated_at` | `20261211130000-runs-factory-managed-local.sql`, [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md) | built | Run; directory deleted immediately on `completed`/`rejected`/`stopped`, kept 24 h on `failed`/`needs_attention` |
| `run_local_turns` | Per-session local Copilot SDK pass tracking (`planner_initial`, `planner_revise`, `planner_fix`, `planner_replan`, `implement_piece`, `review_piece`, `fix_piece`, `resolve_conflicts`, `fix_visual_evidence`), commit SHAs, status (`queued`, `running`, `completed`, `failed`, `aborted`, `timed_out`), heartbeat, failure telemetry (`failure_category`, redacted `error_detail`, `exit_code`, `exit_signal`, `retry_count`, `tool_call_count`, `failed_tool_count`, `prompt_summary`, `last_output_excerpt`, `status_history_json`), and active bundled phase agent attribution (`agent_package`, `agent_name`, `agent_skills_json`, `agent_scripts_json`) | `session_row_id` PK (FK `run_sessions`), `run_id` (FK `runs`), `pass_kind`, `base_sha`, `result_sha`, `status`, `failure_category`, `error_code`, `error_note`, `error_detail`, `exit_code`, `exit_signal`, `retry_count`, `tool_call_count`, `failed_tool_count`, `prompt_summary`, `last_output_excerpt`, `status_history_json`, `agent_package`, `agent_name`, `agent_skills_json`, `agent_scripts_json`, `started_at`, `ended_at`, `heartbeat_at` | `20261211130000-runs-factory-managed-local.sql`, `20261212120000-runs-local-session-telemetry.sql`, `20261213230000-runs-local-turn-agent.sql`, [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md) | built | Run; cascades with its session (local-only fields never synced to artifact branches) |
| `run_local_session_events` | Append-only, secret-redacted local Copilot SDK session console transcript (`status`, `prompt`, `assistant_message`, `tool_start`, `tool_result`, `permission`, `retry`, `usage`, `error`, `truncated`) backing `/api/runs/:id/console` and SSE `/api/runs/:id/console/stream` | `seq` INTEGER PK AUTOINCREMENT, `run_id` (FK `runs` ON DELETE CASCADE), `session_row_id` (decoupled from `run_sessions` replacement on hydration), `kind`, `payload_json`, `occurred_at`; indexes `(run_id, seq)` and `(session_row_id, seq)` | `20261212120000-runs-local-session-telemetry.sql`, [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md), [ADR 0004](../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) | built | Local-only (never synced to `software-factory-artifacts-*`); purged 30 days after run reaches a terminal state, and cascades with run deletion |
| `run_sessions` | Sessions per role and piece, with cumulative usage and nullable resolver model provenance (`configured` or `provider`) | `id` PK, `run_id`, `piece_id`, `role`, `upstream_ref`, `state`, `usage_source` | PR #22, run engine spec | PR #22; re-cut | Run |
| `run_cost_checkpoints` | Normalized AI credits and premium requests per stage and pass, cumulative source coverage and observation order; null is unmeasured | PK `(run_id, stage, run_session_id, source, source_id)`; composite FK `(run_id, run_session_id)` to `run_sessions`; `observation_marker` | Tasks API and Copilot SDK observations; `20261205230210-runs-cost-checkpoints.sql` | PR #70 | Run; also deleted with its session |
| `run_plan_revisions` | Plan revisions and the owner's decisions | PK `(run_id, revision)` | PR #22 | PR #22 | Run |
| `run_review_rounds` | Review rounds per piece or head | PK `(run_id, piece_id, attempt)` | PR #22 | PR #22 | Run |
| `run_pieces` | BYOC pieces: scope, state, work item, branch, pull request | PK `(run_id, piece_id)`, UK `(run_id, ordinal)` | PR #22, BYOC spec | PR #22; change proposed | Run |
| `run_conflict_stages` | Bounded conflict validation and the exact reviewed head/check-test-merge evidence accepted for merge readiness | `run_id` PK, `outcome`, `attempts`, `expected_head_sha`, `expected_base_sha`, `test_merge_base_sha`, `test_merge_sha`, `deadline_at` | PR #65, run engine spec | PR #65 | Run |
| `run_conflict_attempts` | Ordered history of automatic and owner-requested resolver attempts; guidance and pinned merger stay with each attempt, while state, outcome and observed model may be updated | PK `(run_id, attempt)`; `trigger`, `guidance`, `merger_model`, `observed_model`, `expected_head_sha`, `expected_base_sha`, `state`, `outcome`, `problem_code`, `problem_note` | `20261206085000-runs-conflict-attempts.sql`, [issue #76 plan](../plans/issue-76/plan.md) | PR #81 | Run |
| `run_piece_dependencies` | Which piece waits for which; replaces `depends_on` JSON | PK `(run_id, piece_id, depends_on)` | BYOC spec | proposed | Run |
| `needs_you_items` | Needs you items, run-scoped or factory-scoped | `id`, `kind`, `scope`, `run_id`, `piece_id`, `subject`, `action`, `reason`, `decision`, `state`, `opened_seq`, `closed_seq` | Run engine spec | proposed | Run; factory-scoped: 30 days after closing |
| `run_defaults` | Default runtime and models per role | `user_id` PK, `runtime` (was `work_mode`) | PR #22 | PR #22; change proposed | Kept |
| `run_activity` | PR #22's activity log | `id` INTEGER PK, `run_id` | PR #22 | Dropped for `run_events` | — |

The Insights projection uses `run_sessions_insights_window` on the observation/update timestamp and
`run_cost_checkpoints_by_session` on `(run_id, run_session_id)` to select in-window runs and read their complete
session histories. Both indexes are runs-owned (`20261208140000-runs-insights-window.sql`); no usage data is duplicated.

For Factory-managed runs (`20261211130000-runs-factory-managed-local.sql`, migration v36, [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md)),
`runs.merger_effort` persists the owner-chosen reasoning effort for the `merger` role (nullable `TEXT`, 1–32 chars),
`run_local_turns_active` indexes `run_local_turns(run_id) WHERE status IN ('queued', 'running')` so startup recovery
and slot tracking find active local passes in O(1), and the three new `run_effects` kinds reconcile deterministically:
`push_branch` (`subject = 'push:<branchName>:<commitSha>'`) against the remote branch head/ancestry,
`create_pull` (`subject = 'pull:<branchName>'`) against `findPullByHead`, and
`update_pull_body` (`subject = 'pull-body:<pullNumber>:<contentHash>'`) against the deterministic run marker in `pull.body`.
Migration v41 (`20261213230000-runs-local-turn-agent.sql`) adds nullable `agent_package` and `agent_name` (1–64 chars) plus default-`'[]'` `agent_skills_json` and `agent_scripts_json` (valid JSON ≤ 4,096 bytes) on `run_local_turns` to record each turn's bundled phase Open Plugin package, active agent, preloaded skills, and helper script basenames without breaking pre-v41 rows.

### `runtimes.github-managed` and `runtimes.factory-managed`

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `github_managed_runs` | Per run: issue, base branch, model, review topics, plan path, linked pull request, head, counters | `run_id` PK, `pull_number`, `head_sha` | [GitHub-managed spec](../superpowers/specs/2026-11-29-github-managed-runtime-design.md) | proposed | Run |
| `github_managed_passes` | One row per pass: effect, outcome | `id`, `run_id`, `kind`, `ordinal`, `effect_id`, `session_id` | GitHub-managed spec | proposed | Run |
| `task_workspaces` | ADR 0013's single-session workspace table; superseded by `runs`-owned `run_workspaces` (ADR 0030) | `run_id` PK, `state`, `keep_until` | [Factory-managed spec](../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) | superseded by ADR 0030 | — |
| `factory_managed_runs` | ADR 0013's single-session run fields; superseded by `runs`-owned `run_workspaces` and `run_local_turns` (ADR 0030) | `run_id` PK | This page (off `runs`, ADR 0021 rule 12) | superseded by ADR 0030 | — |

### `byoc`

Named by the [BYOC runs and dispatch spec](../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) (ADR 0019).

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `runners` | Paired runners: key, state, default, versions, capacity, heartbeat | `id` PK, `public_key` UK, `state`, `is_default` | BYOC spec | proposed | Kept after unpairing, so the key is never accepted again |
| `runner_pairings` | Single-use pairing tickets, valid 10 minutes | `id` PK, `secret_hash`, `state`, `expires_at`, `runner_id` | BYOC spec | proposed | 1 day after expiry (proposed) |
| `runner_leases` | One run session's lease on one runner, with its epoch and waiting order | `id` PK, `runner_id`, `run_id`, `run_session_id`, `epoch`, `state` | BYOC spec | proposed | Run |
| `byoc_settings` | The account limit (default 3) and the lapse window (default 30 minutes) | Singleton † | BYOC spec | proposed | Kept |

### `drafts`

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `drafts` | A work item being drafted: state, current version, published reference, usage | `id` PK, `user_id`, `connection_id`, `state`, `current_version`, `publish_effect_id` | Factory-managed spec (ADR 0014) | proposed | Discarded: 30 days after discard; published: kept |
| `draft_versions` | Append-only versions of the draft's fields | PK `(draft_id, version)` | Same | proposed | With its draft |
| `draft_messages` | The drafting conversation; append-only | PK `(draft_id, seq)` | Same | proposed | Deleted 30 days after the draft is published or discarded |

### `customizations` (PR #23's `capabilities`)

The [plugins and loadouts spec](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) adds the plugin, blob and run-loadout tables and changes PR #23's before it merges; the [gateway spec](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) changes listings. *Owner* below means "until the owner deletes the entry", which is refused while a default loadout or an unfinished run references it.

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `skills`, `mcp_servers` | Store entries, built-in or the owner's; `mcp_servers` gains `owner_plugin_id` | `id` PK, `name` (unique ignoring case), `origin`, `archived_at` | PR #23 | PR #23; column proposed | Owner |
| `skill_versions` | Immutable skill versions | PK `(skill_id, version)`, `content_hash` | PR #23 | PR #23 | Owner |
| `skill_files` | A version's files; contents move to blobs | PK `(skill_id, version, path)`, `blob_hash` (was `content`) | PR #23, plugins spec | PR #23; change proposed | Owner |
| `mcp_server_versions` | Immutable server definitions; gains `plugin_version_id` | PK `(server_id, version)`, `transport`, `target` | PR #23 | PR #23; column proposed | Owner |
| `mcp_server_secrets` | Named secrets: vault reference, confirmed target | PK `(server_id, name)`, `vault_ref` | PR #23 | PR #23 | Owner |
| `mcp_tool_listings` | Tool listings and acceptance; `source` becomes `listed` or `gateway`, plus `found_in_run_id` and `mcp_revision`, the MCP revision the server spoke when listed (ADR 0024 rule 8) | `id` PK, `(server_id, listed_version)`, `accepted_at` | PR #23, gateway spec, ADR 0024 | PR #23; change proposed | Owner |
| `default_loadout_settings`, `_skills`, `_tools` | The owner's default loadouts per role | `user_id`, `role`, `skill_id` or `(server_id, tool)` | PR #23 | PR #23 | Kept |
| `default_loadout_plugins` | Plugins in the default loadouts | `user_id`, `role`, `plugin_id` | Plugins spec | proposed | Kept |
| `plugins`, `plugin_versions`, `plugin_version_decisions`, `plugin_files`, `plugin_parts` | Plugins, content-addressed versions, review decisions, files, typed parts | `plugins.id`; UK `(plugin_id, tree_hash)`; `(version_id, path)` | Plugins spec | proposed | Owner |
| `customization_blobs` | File bytes by SHA-256: skill and plugin files, manifests | `hash` PK, `size`, `bytes` | Plugins spec | proposed | Until nothing references it |
| `run_loadouts`, `run_loadout_items`, `run_loadout_files` | A run's pinned loadouts, allowlist and files, written as the run is created | PK `(run_id, role)` | Plugins spec | proposed | Its run |

`mcp-gateway` has no tables: it keeps its state in memory, reads `run_loadout_items`, stores pending listings through `customizations` and appends `tool.called` through `runs`. `http` has none.

### `jobs`

Owned by `src/server/jobs/` ([ADR 0029](../adr/0029-scheduled-jobs-on-the-artifact-branch.md), proposed; [scheduled jobs design](../superpowers/specs/2026-12-10-scheduled-jobs-artifact-branch-design.md)). Durable source of truth is `jobs/<job-id>/` on each connected repository's artifact branch; the cache tables below are disposable projections rebuilt by incremental SHA-based sync.

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `job_instance_meta` | Local singleton instance identifier (`inst-<hex8>`) used for Git-CAS slot claims and execution leases | `id` = 1 PK, `instance_id`, `created_at` | `20261210150000-jobs-store`, ADR 0029 | built | Kept per instance |
| `job_branch_sync` | Last projected artifact-branch head SHA and sync error code per connection | `connection_id` PK, `user_id`, `synced_head_sha`, `last_synced_at`, `sync_error_code` | `20261210150000-jobs-store`, ADR 0029 | built | With its connection |
| `job_records` | Cached projection of `jobs/<job-id>/job.yaml` (contract, status, `current_version`, `deleted_at`) keyed by blob SHA, plus last skipped-slot diagnostics | PK `(connection_id, job_id)`, `user_id`, `blob_sha`, `status`, `current_version`, `cron`, `timezone`, `target_branch`, `runtime`, `output_policy`, `last_schedule_error_code`, `last_schedule_error_at` | `20261210150000-jobs-store`, ADR 0029 | built | Mirrors artifact branch |
| `job_versions` | Cached projection of immutable `jobs/<job-id>/versions/v<N>.yaml` snapshots | PK `(connection_id, job_id, version)`, `blob_sha`, `saved_at`, `note`, `contract_json`, `instructions` | `20261210150000-jobs-store`, ADR 0029 | built | Mirrors artifact branch |
| `job_runs` | Cached projection of `jobs/<job-id>/runs/<run-key>.yaml` (slot claim, lease, neutralized inputs/outputs, credits, staged drafts) | PK `(connection_id, job_id, run_key)`, `blob_sha`, `run_number`, `trigger`, `scheduled_slot`, `claimed_by_instance_id`, `lease_expires_at`, `outcome`, `credits`, `drafts_json`; partial index `job_runs_active` WHERE `outcome = 'running'` | `20261210150000-jobs-store`, ADR 0029 | built | Mirrors artifact branch |
| `job_draft_publish_effects` | Idempotent ADR 0018 effect ledger for owner-initiated publication of staged job draft issues (`in_flight`, `confirmed`, `uncertain`, `failed`) | `id` PK, UK `(user_id, request_id)`, UK `(connection_id, job_id, run_key, draft_id)`, `request_hash`, `state`, `issue_number`, `issue_url`, `problem_code` | `20261210150000-jobs-store`, ADR 0029 | built | Kept as publish receipt history |
| `job_github_launch_effects` | Idempotent ADR 0018 effect ledger for `github_managed` tracking-issue creation and `assignCopilot` launches | `id` PK, UK `(connection_id, job_id, run_key)`, `state`, `issue_number`, `issue_url`, `problem_code` | `20261210150000-jobs-store`, ADR 0029 | built | Kept as launch receipt history |
| `job_pending_completions` | Durable local retry queue for completed job runs whose final commit to the artifact branch failed transiently | PK `(connection_id, job_id, run_key)`, `user_id`, `run_doc_json`, `attempts`, `created_at`, `updated_at` | `20261210150000-jobs-store`, ADR 0029 | built | Cleared once completion commit succeeds |

### `tasks` (history)

| Table | Holds | Key columns | Source | Status | Retention |
|---|---|---|---|---|---|
| `tasks` | PR #13's single-session tasks | `id` PK, `connection_id`, `work_item_key`, `runtime_kind`, `state` | 001 | built; replaced by runs, read-only | Kept |
| `task_observations`, `task_starts`, `task_controls`, `task_sdk_usage`, `task_start_options` | Observed state, supervised starts, controls, SDK usage, model choice | `task_id` | 006 to 010 | built; read-only | Kept |

## Cross-module references

A foreign key into another module's table never cascades (ADR 0021 rule 13). References into the vault are never foreign keys: they cross files.

| From (owner) | Column | To (owner) | Kind |
|---|---|---|---|
| Owner-scoped tables (all modules) | `user_id` | `users` (`identity`) | FK |
| `repo_connections` (`connectors`); `tasks` | `(identity_id, user_id)`; `(copilot_identity_id, requester_id)` | `identities` (`identity`) | FK |
| `connection_access` (`connectors`) | `(grant_id, user_id, identity_id, purpose)` | `delegated_grants` (`identity`) | FK, to be dropped |
| `repo_connections` (`connectors`) | `azure_devops_grant_id` | `azure_devops_grants` (`identity`) | FK, proposed |
| `runs`, `drafts`, `poll_cursors`, `credential_issuances`, `tasks` | `connection_id` | `repo_connections` (`connectors`) | FK |
| `artifact_branches`, `artifact_effects`, `work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox` (`connectors`) | `connection_id`; `user_id`; `repo_id` (`work_item_metadata`) | `repo_connections`; `users` (`identity`); `repositories` | FK |
| `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions` (`jobs`) | `connection_id`; `user_id` (where present) | `repo_connections` (`connectors`); `users` (`identity`) | FK |
| Runtime tables, `run_loadouts`, `run_loadout_items`, `run_loadout_files`, `credential_issuances` | `run_id` | `runs` (`runs`) | FK |
| `mcp_tool_listings`; `github_managed_passes` | `found_in_run_id`; `effect_id`, `session_id` | `runs`; `run_effects`, `run_sessions` | FK, proposed |
| `drafts` | `publish_effect_id` | `run_effects` (`runs`) | FK |
| `run_effects` (`runs`) | `draft_id` | `drafts` (`drafts`) | FK, proposed: one ledger for runs and drafts |
| `run_cost_checkpoints` (`runs`) | `run_id`, `run_session_id` | `runs`, `run_sessions` (`runs`) | FKs; delete cascades |
| `runner_leases` (`byoc`) | `run_id`, `run_session_id` | `runs`, `run_sessions` (`runs`) | FK, proposed |
| `runs`, `delegated_grants` (`identity`) | `runner_id` | `runners` (`byoc`) | FK, proposed |
| `run_loadout_items` | `source_id`, `version_id`, `server_version_id` | Customization versions | Reference, no FK: pins outlive a deleted source |
| `needs_you_items`, `management_audit`, `change_notices` | `subject`, `object_id`, `data_json` | Any module | Reference, no FK |
| `delegated_grants`, `azure_devops_grants`, `management_flows`, `mcp_server_secrets` | `credential_ref`, `vault_ref` | `credential_entries` (vault) | Reference across files |

Cross-module writes go through ports: Needs you items through `runs`, audit rows through `management`, vault entries through `identity`, a draft's `create_work_item` effect through the run engine's ledger.

## Invariants the database enforces

| Invariant | How | Table | Status |
|---|---|---|---|
| One current connection per user and repository | `one_current_connection_per_user_repo` WHERE `retired_at IS NULL` | `repo_connections` | built |
| One Sync in flight per connection generation | `repository_sync_in_flight` WHERE `state IN ('queued','running')` | `repository_sync` | built |
| One active device flow per portal session | `management_one_active_flow` | `management_flows` | built |
| One active task per work item; one pending control per task; idempotent starts | `one_active_task_per_repo_item`; `one_pending_control_per_task`; UK `(requester_id, start_request_id)` | `tasks`, `task_controls` | built |
| Rows can't mix identities | Composite FKs to `(id, repo_id, user_id, identity_id)` and `(id, user_id)` | `connection_access`, `repo_snapshots`, `tasks`, `portal_sessions`, `delegated_grants` | built |
| Unique accounts, repositories, grants; singletons | UKs; `CHECK (singleton = 1)` | `identities`, `repositories`, `delegated_grants`; `management_*` | built |
| One non-terminal owned run per work item; idempotent starts; only owned runs poll | Partial UK on `(repo_id, work_item_key)` (`one_active_run_per_issue` WHERE `sync_mode = 'owned' AND state NOT IN ('stopping', 'completed', 'rejected', 'stopped', 'failed')`, allowing mirrored runs and offline duplicate-collision hydration); `runs_due` WHERE `sync_mode = 'owned'`; UK `(user_id, start_request_id)` | `runs` | PR #22; `20261211120200`; ADR 0018 |
| One approved plan revision; one active session per role slot | `one_approved_revision`; `one_active_planner`, `one_active_implementer`, `one_active_reviewer`, `run_session_ids` | `run_plan_revisions`, `run_sessions` | PR #22 |
| One workspace per Factory-managed run; active local turns indexed for recovery | `run_id` PK (`STRICT`, state `CHECK`); `session_row_id` PK + `run_local_turns_active` partial index WHERE `status IN ('queued', 'running')` | `run_workspaces`, `run_local_turns` | built (`20261210150000`) |
| One effect per run (or draft), kind and subject; confirmed only with a reference (including `push_branch`, `create_pull`, `update_pull_body`) | UK `(run_id, kind, subject)`; `CHECK` on `kind`, `state` and `provider_ref` | `run_effects` | built (`20261210150000`); drafts proposed |
| Gapless event `seq` when written | UK `(run_id, seq)`, assigned in the change's transaction; compaction later removes `session.progress` rows | `run_events` | proposed |
| Store names unique ignoring case; versions immutable | Unique index on `lower(name)`; `BEFORE UPDATE` triggers | `skills`, `mcp_servers`; `skill_versions`, `skill_files`, `mcp_server_versions` | PR #23 |
| Drafts' versions and messages append-only | Triggers refuse UPDATE, and DELETE while the draft is `open` or `publishing`, so only the purge deletes | `draft_versions`, `draft_messages` | proposed |
| One task-session slot | Partial UK WHERE `state IN ('cloning','in_session')` | `task_workspaces` | superseded by ADR 0030 |
| One live owner grant, one live BYOC grant per runner, one organization grant per organization | Partial UKs (identity spec); on `organization` WHERE `state <> 'revoked'` (proposed here) | `delegated_grants`, `azure_devops_grants` | proposed |
| One live lease per run session; one default runner | Partial UKs (proposed here) | `runner_leases`, `runners` | proposed |
| Blobs named by their hash; one plugin version per tree; one loadout per run and role | `hash` PK; UK `(plugin_id, tree_hash)`; PK `(run_id, role)` | customizations | proposed |
| One ledger row per migration | `name` PK | `schema_migrations` | proposed |
| One bound artifact branch per connection, with strict alias, state, reason and SHA pairing | `connection_id` PK; `CHECK` constraints on `owner_alias`/`branch_name` (or unbound `needs_recovery` + `OWNER_ALIAS_UNAVAILABLE`) and `state`/`reason_code`/SHAs | `artifact_branches` | built |
| One artifact effect per owner command, valid namespace/path pairing, confirmed only with matching evidence and at most three attempts | UK `(user_id, connection_id, scope_id, operation, request_id)`; `CHECK (attempts BETWEEN 0 AND 3)`; `CHECK` on `operation`/`namespace`/`repository_path` and confirmed SHAs/evidence; `artifact_effects_unsettled` | `artifact_effects` | built |
| One local jobs instance identity; valid job slugs, tombstones, paired schedule diagnostics, trigger/slot pairing, non-negative completion retry counts, and idempotent confirmed-with-evidence draft/launch effects | Singleton `id = 1` (`inst-<hex8>`); `CHECK` on `job_id`, `(status = 'deleted') <-> (deleted_at IS NOT NULL)`, `(last_schedule_error_code IS NOT NULL) <-> (last_schedule_error_at IS NOT NULL)`, `(trigger = 'schedule') <-> (scheduled_slot IS NOT NULL)`, `attempts >= 0`; UK `(user_id, request_id)` and UK `(connection_id, job_id, run_key, draft_id)` with confirmed issue URL/number `CHECK` | `job_instance_meta`, `job_records`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions` | built |

Attachment reservations (`namespace = 'attachments'`, `operation = 'put_artifact'`)
count unsettled and confirmed uploads against the 10-image batch limit. Unknown
writes stay `uncertain` until provider evidence confirms the recorded blob SHA
and SHA-256 digest; a missing path alone does not rule out a late write.

## Migration and backup procedure

At start-up, before the server reports ready (ADR 0021 rules 2 to 10):

1. Take the instance lock and open both databases: WAL, foreign keys on (ADR 0004).
2. Read the applied list from `schema_migrations`. Without a ledger, `user_version` *n* of 10 or less means `001` to *n*; above 10 means a database from a serial-numbered branch: refuse with `MIGRATION_UNKNOWN`.
3. Compare it with the build's list: every `.sql` file sorted by name, hashed with LF line endings. The applied list must be a prefix of it; otherwise refuse with `MIGRATION_UNKNOWN`, naming the first mismatch.
4. If nothing is pending and the ledger exists, go to step 8.
5. If the database holds data, copy both files with `db.backup()` into `backups/<UTC time>/`, open each copy and read its `user_version`. On any failure, delete the partial pair and refuse with `BACKUP_FAILED`.
6. Without a ledger, create `schema_migrations` and backfill `001` to *n* in one immediate transaction.
7. Apply each pending file in name order, each in one immediate transaction: run it, insert its ledger row, set `user_version` to the row count. A failure rolls back that file, and the factory refuses to start with `MIGRATION_FAILED`, naming the file and SQLite's error.
8. Delete pairs beyond the last 3, check each module's declared tables and indexes (replacing `hasCurrentSchema`'s fixed lists), and report ready.

```sql
-- Illustrative. name: '001-foundation', '20261129120000-runs-run-events'
CREATE TABLE schema_migrations (
  name TEXT NOT NULL PRIMARY KEY,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  applied_at INTEGER NOT NULL,
  factory_version TEXT NOT NULL
) STRICT;
```

**Table rebuilds.** Assumption: SQLite changes a `CHECK` constraint only by rebuilding the table; with foreign keys on, dropping the old table deletes its children through `ON DELETE CASCADE`; and `PRAGMA foreign_keys` can't change inside a transaction. So a file whose first line is `-- foreign_keys: off` (proposed) runs with foreign keys off around its transaction and `PRAGMA foreign_key_check` before the commit. Confirmed by a runner test that rebuilds `repository_sources` under `repository_rows`.

**Rollback** (ADR 0021 rule 11): stop the factory; move `factory.sqlite`, `credentials.sqlite` and their `-wal` and `-shm` files aside; copy the pair from `backups/<time>/`; start the previous build. The vault key doesn't change.

**Tests** (ADR 0025, Wave 4): a fresh database and one upgraded from each `user_version` 0 to 10 end with the same `sqlite_schema`; an extra, changed or skipped file is refused; a failing file leaves the previous state; names match the pattern and sort after `main`'s newest.

## Changes `main`'s and the pull requests' tables need

| Table | Change | Why |
|---|---|---|
| `tasks` and its five tables | Read-only history; `runtime_kind` keeps its values, its TypeScript enum becomes `taskRuntime`; runs use `RuntimeKind` | Contract spec |
| `management_settings` | Drop PR #22's `team_runs` and `repository_enabled`; gain instance values no module owns (the Entra client ID, ADR 0015). A module's own values live in its table, as `byoc_settings` does | ADR 0011 rules 4 and 8 |
| `connection_access`; `delegated_grants`, `copilot_defaults`; `management_settings` | The owner grant replaces the `portal`, `repository` and `copilot` purposes, in one file per module. `YYYYMMDDHHMMSS-connectors-drop-access-grant.sql` drops `connection_access`'s grant FK and sorts before `YYYYMMDDHHMMSS-identity-owner-grant.sql`, which drops `copilot_defaults`, rebuilds `delegated_grants` for `kind = 'owner'` only and adds the `portal_sessions` and `management_flows` columns, because that FK names `purpose`; `YYYYMMDDHHMMSS-management-drop-repository-enabled.sql` drops `repository_enabled`. Removing the legacy mode adds `YYYYMMDDHHMMSS-identity-drop-legacy-mode.sql` (`oauth_intents`, `legacy_portal_claims`). `kind = 'runner'` and `runner_id` arrive with `YYYYMMDDHHMMSS-identity-byoc-grants.sql`, timestamped after the `byoc` migration that creates `runners`, which rebuilds `delegated_grants` again, since SQLite can't add a foreign key in place | ADR 0022 |
| `repo_connections`; `repository_sources`, `repository_rows` | New columns; `source` gains `metadata`, a rebuild under `repository_rows`, which gains `item_key` in the same `connectors` migration | ADRs 0015, 0020 |
| `runs` | `work_mode` becomes `runtime`; `state` gains `queued`; `user_id` and the identity replace the `requester_*` columns; GitHub-only columns move to the connection or a runtime table | ADRs 0010, 0011, 0018 |
| `run_pieces`, `run_plan_revisions` | Drop the CHECKs that hard-code 6 pieces, 2 rounds and 3 revisions: tuned limits live in `limits_json` | ADR 0011 rule 8; ADR 0018 |
| `run_sessions`; `run_effects`; `run_requests` | No `work_mode`; `usage_source` `agent-tasks`, `sdk` or `runner`. The contract's kinds (no `create_session`, `resume_session`), `performer`, `draft_id`; `state` gains `abandoned`; `provider_ref` becomes `platform_ref`. Key `(run_id, request_id)`; `receipt_json`, `applied_at` | Contract spec; ADR 0018 |
| `run_activity` | Replaced by `run_events` | ADR 0020 |
| PR #23's tables | Module `customizations`; `skill_files.content` moves to blobs; plugin columns; listings' `source` and `mcp_revision`; declared tools retired | ADRs 0016, 0017, 0024 |
| Both `011` files | Renamed to timestamped names before merging | ADR 0021 rule 8 |

## Conventions for new tables

What `main` does, kept for new tables (ADR 0021 rule 15):

| Concern | `main` | New tables |
|---|---|---|
| Ids | `TEXT NOT NULL PRIMARY KEY`, opaque; singletons `INTEGER PRIMARY KEY CHECK (singleton = 1)`; logs `INTEGER PRIMARY KEY` (`management_audit`) | Same; children keyed by parent, as `(run_id, revision)` |
| Times | `INTEGER` named `*_at`, UTC milliseconds (inferred from `task_sdk_usage.observed_at`'s bound, `253402300799999`) | Same; RFC 3339 only at the API |
| JSON | `TEXT` with `CHECK (json_valid(…))`: `payload_json`, `intent_json`, also `payload`, `context`, `sources` | Same, always named `*_json`, with a length bound |
| Booleans | `INTEGER NOT NULL CHECK (x IN (0, 1))` | Same |
| Enumerations | `TEXT` with `CHECK (x IN (…))`, lower snake case; only `oauth_intents.provider` says `azure-devops` | Same; a shared API value (`RuntimeKind`, `Platform`) is stored as the API spells it (`github-managed`) |
| Text | Bounded by `CHECK (length(x) …)` in `006` to `010` and PR #22 | Always bounded |
| Strictness | `STRICT` in `006` to `010` and PR #22; not in `001` to `005` or PR #23 | Always `STRICT` |
| Invariants | Partial unique indexes named for the rule; paired-null checks; identity-binding composite FKs; `generation` guards; unmeasured usage NULL, never 0 | Same |

## Not confirmed

- Whether anything still uses `repo_snapshots` after `003`.
- What `repository_enabled` controls (the identity spec drops it on its name alone); whether `main` purges expired sessions, intents, claims and flows.
- Every column marked †.

## References

- ADRs: [0004](../adr/0004-storage-embedded-sqlite-and-a-separate-vault.md) · [0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [0027](../adr/0030-factory-managed-local-sdk-orchestrator.md); 0018, 0021 and 0022 above
- Specs: [runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md) · [factory-managed runtime parity](../superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md) · [storage and container](../superpowers/specs/2026-11-26-storage-and-container-design.md) · [GitHub team runs](../superpowers/specs/2026-11-28-github-team-runs-design.md) · [skill and MCP server stores](../superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md) · [BYOC runner](../superpowers/specs/2026-11-29-byoc-runner-design.md)
- Diagrams: [E1 · Data model](diagrams/e1-data-model.md) · [C3a · Factory server components](diagrams/c3a-factory-server-components.md) · [S11 · Stop and recovery](diagrams/s11-stop-and-recovery.md) · [Architecture overview](README.md), section 6 · [Glossary](../../GLOSSARY.md)
- SQLite, checked 29 November 2026: [online backup API](https://www.sqlite.org/backup.html); [better-sqlite3 API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md).
