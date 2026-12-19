# Data model

One process holds the instance lock for one private, local data directory.
[`factory.sqlite`](../../src/server/core/persistence/open.ts) stores application state;
[`credentials.sqlite`](../../src/server/slices/identity/credentials.ts) stores encrypted values.
Both use SQLite in WAL mode. The databases are **not** interchangeable with the
repository's artifact branch. See [E1](diagrams/e1-data-model.md) for the core relationships.

## Application tables

The [migration registry](../../src/server/core/persistence/migrations.ts) (currently schema
**`v51`**) and registered SQL are the source of truth for columns, constraints and
indexes. Use the owning module's operations rather than writing another module's tables
directly.

| Responsibility | Tables in `factory.sqlite` |
|---|---|
| [Identity](../../src/server/slices/identity/) and sessions | `users`, `identities`, `portal_sessions`, `oauth_intents`, `delegated_grants`, `copilot_defaults`, `legacy_portal_claims`, `runner_copilot_grants` |
| Connection identity and access | `repositories`, `repo_connections`, `connection_access` |
| [Identity grant bindings](../../src/server/slices/identity/grant-bindings.ts) | `identity_grant_bindings` |
| [Linked authorization](../../src/server/slices/identity/linked-authorization.ts) | `identity_linked_flows` |
| [Hosted connector profiles and authorization](../../src/server/slices/repo-connectors/profiles-store.ts) | `connector_profiles`, `repo_connector_bindings` |
| [Classic Git](../../src/server/slices/repo-connectors/local-git/) | `local_git_selections`, `local_git_bindings`, `local_git_operations` |
| [Settings](../../src/server/slices/settings/) and device flows | `management_owner`, `management_pairing`, `management_claims`, `management_pair_attempts`, `management_flows`, `management_flow_admission`, `management_settings`, `management_audit`, `factory_instance` |
| [Repository snapshots](../../src/server/slices/repositories/) and [issue edits](../../src/server/slices/issues/) | `repo_snapshots`, `repository_sources`, `repository_rows`, `repository_sync`, `repository_issue_updates` |
| [Artifact storage and metadata sync](../../src/server/slices/artifacts/) | `artifact_branches`, `artifact_effects`, `attachment_batches`, `work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox` |
| [Runs](../../src/server/slices/runs/store/store.ts) | `run_defaults`, `runs` (includes `work_mode IN ('github_managed', 'factory_managed', 'byoc')` and `runner_id` for BYOC), `run_plan_revisions`, `run_pieces`, `run_sessions`, `run_review_rounds`, `run_conflict_stages`, `run_conflict_attempts`, `run_takeover_intents` |
| [Phase handoffs](../../src/server/slices/runs/store/handoff-queries.ts) | `run_phase_holds`, `run_piece_review_controls`, `run_piece_decisions` |
| Commands, effects and observations | `run_requests`, `run_effects`, `run_activity`, `run_activity_events` (unified across `github_managed`, `factory_managed`, `byoc`), `run_cost_checkpoints` |
| Factory-managed execution | `run_workspaces`, `run_local_turns`, `run_local_session_events`, `run_local_history` |
| [Scheduled jobs](../../src/server/slices/jobs/store/store.ts) | `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions` |
| [Agent](../../src/server/slices/agents/), [skill](../../src/server/slices/skills/) and [plugin](../../src/server/slices/plugins/) stores | `agents`, `agent_versions`, `skills`, `skill_versions`, `skill_files`, `plugins`, `plugin_versions`, `plugin_files` |
| [MCP definitions](../../src/server/slices/mcp-servers/) and [pinned run loadouts](../../src/server/slices/loadouts/) | `mcp_servers`, `mcp_server_versions`, `mcp_server_secrets`, `mcp_tool_listings`, `default_loadout_settings`, `default_loadout_skills`, `default_loadout_plugins`, `default_loadout_tools`, `run_loadouts`, `run_loadout_items`, `run_loadout_blobs` |
| [BYOC runners, leases, questions and MCP audit](../../src/server/slices/runners/store/store.ts) | `byoc_settings`, `runners` (includes `engine_available`, `copilot_token_lent`), `runner_pairings`, `runner_copilot_flows`, `runner_artifact_publications`, `runner_artifact_snapshots`, `byoc_leases`, `byoc_questions`, `byoc_tool_audit` |
| [Single-session tasks](../../src/server/slices/tasks/) | `tasks`, `task_observations`, `task_starts`, `task_controls`, `task_sdk_usage`, `task_start_options` |

The vault contains `credential_entries` and `vault_marker`, not application tables.
AES-256-GCM binds each encrypted value to its reference and purpose. The marker checks
the key. Vault writes commit separately: on application failure delete the new reference;
retire the old one **after** commit ([grant replacement](../../src/server/slices/identity/module.ts)).

Migrations v47-v48 append non-secret hosted connector metadata after Classic Git v46.
`connector_profiles` keeps immutable versions under one profile ID; an update names
both that ID and its expected generation. `repo_connector_bindings` retains the exact
profile generation, grant, principal and native repository for each connection generation,
plus optional Azure Boards scope/defaults. Replacement does not overwrite that history.
Foreign keys do not cascade away historical authority. SQL alone creates no inferred
authorization: identity can backfill only proven public-device GitHub.com grants.

Migration v49 adds identity-owned linked authorization intents. Each pins the original
owner/session, profile generation, App registration and purpose. Confirmation and grant
persistence share one application transaction. Device codes and checkpointed tokens
are vault values, never application columns. Superseded and terminal vault references
remain tracked until deletion succeeds; reconstruction retries cleanup. Poll reservations,
expiry and terminal receipt retention are bounded. The table deliberately has no
cascading session foreign key that could orphan its vault references on logout.

Classic Git v46 keeps the host path and filesystem identity in the installation.
There is no repository token. A prepared operation records the intended Git
commit and old refs so a restart can confirm a completed write. For an issue
with images, the attachment batch is reserved, released or confirmed in the
same SQLite transactions as its local operation receipt. Migration v50
adds `run_local_history`: a plan, owner decision or verdict is recorded in the
same transaction as its run change, keyed by run and immutable artifact path.

The legacy `task_controls` table remains part of the schema. The portal does not
queue new answer or stop commands there, but [task outcome recording](../../src/server/slices/tasks/store/outcomes.ts)
still checks for pending controls on existing tasks.

## Runs

- `one_active_run_per_issue` applies to an **owned** run on `(repo_id, work_item_key)`,
  excluding `stopping` and terminal states. Mirrored rows can coexist. Only one plan
  revision per run can have decision `approve`.
- [Migration v51](../../src/server/core/persistence/migrations/20261218210000-runs-phase-handoffs.sql)
  adds three runs-owned tables without backfilling a starting commit or owner consent.
  `run_phase_holds` keeps one hold per run: the original pass, session and attempt,
  comparison endpoints, observed head, branch or PR, cause and up to 20 offending paths.
- The initial planner's `run_sessions.head_sha` records the planning base. A
  factory-managed workspace retains that base separately from the checkout
  at `run_local_turns.base_sha`. A missing launch commit stays null on a
  scope hold, even if the repository can supply today's target.
- `run_piece_review_controls` records the starting SHA with the first implementation
  session, never from a later retry. A version check protects the current decision,
  claimed session, automatic-fix closure, owner cycle count and last unchanged fix.
  The `run_pieces.rounds_used` limit stays at two. Failed checks keep bounded evidence
  and comparison references; native reviews keep a provider reference and head, not a body.
  A pending decision binds the ownership epoch, posted review attempt, code and
  branch commits, and evidence digest. It closes automatic spending and counts
  all open findings and failed checks, without recording an owner choice.
  A fix request increments `owner_cycles` once and changes `pending` to
  `requested`, without claiming a session. Dispatch changes it to `claimed`
  by version check in the transaction inserting the implementer session row.
  The row ID, not the provider task ID, links the claim. A GitHub fix uses
  `mention:fix:<piece>:<attempt>:owner:<decision-id>` for both normal and
  native feedback. A retry of the command cannot repeat that write.
  The handoff clears the grant, not automatic closure or the cycle count.
  `last_unchanged_fix_attempt` identifies the review whose completed fix
  left the head unchanged. Acceptance retains `accepted` and the unresolved
  evidence. Rechecking either clears the decision or gives remaining
  blockers a fresh identity.
- `run_review_rounds.verdict_json` retains the structured piece verdict when native
  feedback arrives. On completed reviews with feedback, `api_review_reason` stores
  `FEEDBACK_` plus the SHA-256 digest of the PR, head, provider reference and ordered
  feedback identities. If feedback exceeds the collection limits before it can
  be bound, the completed review keeps its head and provider reference with
  `REVIEW_FEEDBACK_TOO_LARGE` and a null count, not zero. An inline finding
  missing from the feedback similarly records `NATIVE_REVIEW_INCOMPLETE`.
  A verified review-only successor after an unchanged fix carries the
  completed native reference. Its `follow_up_ref` binds the original API head
  and the new review publication as `unchanged:<api-head>:<publication>`.
  If only the assigned document changed but the reviewer failed or returned
  a malformed verdict, the failed round keeps just this link. A discarded
  review can also link a correction verified from its original start. A
  verified empty commit between turns extends the link on the last round.
  Starting at the native review, each link must end at the next review's
  start or the saved PR head. A retry without output cannot establish a
  different start. An older in-flight review with an unsaved start must
  prove the intervening diff before its result or correction can advance.
  A retry can use the original native record without accepting the discarded
  verdict. A verified change to the implementation clears the unchanged-fix
  pointer, not the prior review or the automatic spending limit.
  The factory verifies the new document and rereads feedback on the original
  API head. Skipped reviews keep their skip reason. Older rows have no such
  digest. A count alone cannot recover a missing review.
- `run_piece_decisions` is the append-only choice history. Both decision and request IDs
  are unique within a run. Each choice records the control version, ownership epoch,
  review attempt, reviewed code and branch commits, evidence digest, reason, action and
  time. Guidance belongs to the current decision only, not history or activity.
  Handoff changes dirty the owned snapshot in the same transaction.
- `run_requests` records command receipts. [`run_effects`](../../src/server/slices/runs/store/run-effects.ts)
  deduplicates `(run_id, kind, subject)`. States are `reserved`, `in_flight`, `confirmed`,
  `uncertain` and `failed`. Abandoning an unresolved effect currently records `failed`
  with a problem code, not a separate `abandoned` state.
- `run_activity` holds lifecycle entries. `run_activity_events` adds normalized events
  with sequence, category, level, `runtime_source` (`github_managed`, `factory_managed`,
  `byoc`, including 158-event BYOC SDK forwarding) and optional source version for
  deduplication. Its sequence is not a gapless counter per run. The server notifies
  listeners after commit.
- Schema versions `v43`–`v45` (`20261214100000-runs-byoc-work-mode.sql`,
  `20261214100100-capabilities-run-loadouts.sql`,
  `20261214100200-byoc-leases-questions-audit.sql`) add BYOC run binding (`runs.runner_id`),
  content-addressed pinned loadouts (`default_loadout_plugins`, `run_loadouts`,
  `run_loadout_items`, `run_loadout_blobs`), runner readiness columns
  (`runners.engine_available`, `runners.copilot_token_lent`), durable leases (`byoc_leases`),
  owner questions (`byoc_questions`) and metadata-only MCP tool audit (`byoc_tool_audit`,
  never storing arguments, results or secrets).
- The [engine](../../src/server/slices/runs/engine/engine.ts) prunes local session events and activity
  events at level 4 or higher for terminal runs last updated at least 30 days ago.
  This is not a general expiry policy for run history or cost checkpoints.

## Artifact branch

The branch name is `software-factory-artifacts-<owner-alias>`. It has its own root
commit and `manifest.json` ([manifest versions and paths](../../src/shared/slices/artifacts/manifest.ts)).
It has **repository visibility**, not vault privacy. It can contain:

| Namespace | Content |
|---|---|
| `attachments/` | Validated issue screenshots and run evidence. References are pinned to the uploaded content. Unused uploads can remain in Git. |
| `work-items/` and `runs/` | Structured work-item provenance and [run snapshots](../../src/server/slices/runs/snapshot-codec.ts), including instructions, feedback and retry guidance. Sibling `schema.json` files describe the format; [local schemas](../../src/shared/slices/artifacts/branch-metadata.ts) remain authoritative. |
| `jobs/` | Job YAML, immutable instruction versions and execution records. SQLite holds a local projection and outstanding operations. |
| `workers/` | [Runner metadata](../../src/server/slices/runners/worker-artifacts.ts), not runner credentials. |

Run snapshots remain v1. Optional `phaseHold` and per-piece `reviewControl`
preserve the original comparison endpoints, automatic closure, owner count,
control version, decision identity and claimed session. Hosted `pieceDecisions`
contains the recorded choices, never fix guidance or native feedback bodies.
Older records without these fields grant no new consent. The 512 KiB limit
applies to the encoded file. The [codec](../../src/server/slices/runs/snapshot-codec.ts)
selects up to 200 reviews together with up to 500 sessions, retaining the
first planner, each piece's highest attempt, current evidence and sessions
needed for recovery or measured costs. Before trimming history it verifies
the active native review chain and keeps every head-changing link with
its reviewer. Repeated no-output attempts need not all stay on display.
If required evidence cannot fit, publication fails rather than emptying a
verdict. [Hydration](../../src/server/slices/runs/snapshot-hydrator.ts)
validates the bindings and restores sessions before holds and claims.

For [Classic Git](../operations.md#classic-git), a distinct [local format](../../src/shared/slices/artifacts/local-records.ts)
stores complete `work-items/`, `comments/`, `pull-requests/`, `local/counters.json`
and `local/branches/` receipts. Each bounded `runs/` checkpoint names the exact
`history/<run-id>/{plans,decisions,reviews,piece-decisions}/` records and their digests.
`piece-decisions/<piece-id>/<decision-id>.json` records one choice against
the original review and its publication commit. Recovery verifies the
archived documents even when the display window omits their rounds. The
writer publishes a new checkpoint and its new records in one commit. Coalescing
outbox rows does not coalesce decisions or review attempts. The code, plan
documents and reviews live on the run branch, not in the tracker tree.
The commit adding a run pins its starting issue revision. Older pull-request
bodies in the same history can prove a superseded screenshot publication.
After an interrupted acknowledgement, a later checkpoint can build on the
earlier blob only when its confirmed receipt matches the binding and epoch.
An object ID in JSON does not keep a Git object alive. Preserve the
[target and run refs](../operations.md#move-or-recover-a-classic-git-repository)
when copying a tracker.

The [GitHub adapter](../../src/server/slices/artifacts/github/service.ts) serializes writes
against the expected branch head. [Metadata sync](../../src/server/slices/artifacts/metadata-sync/service.ts)
checks changes from other instances and drains an outbox. A verified owner fast-forward
can advance local state. Unexpected changes can put the branch in drift: inspect the
diff before acknowledging it. Do not force-push or use the branch as a database backup.

## Files and backups

| Location in the data directory | Handling |
|---|---|
| `factory.sqlite`, `credentials.sqlite` and their WAL files | Protect the whole directory. Stop the instance before taking a manual backup; restore both databases from the same point in time. |
| `management-vault.key` | Local and hosted vault key. Escrow separately. A database backup alone cannot decrypt credentials. |
| `backups/pre-migration-v<from>-to-v<to>-<timestamp>/` | Automatic SQLite backups before upgrading an existing schema. Includes the vault if present, never the key. No built-in three-backup rotation. |
| `.factory-instance.sqlite` | Instance lock, not application data. |
| `workspaces/<run-id>/` | Local Git workspace. Subject to cleanup, with a 24-hour retention window on designated failures. Not a source for restoring run state. |
| `agents-git/` | [Local agent Git history](../../src/server/slices/agents/git-mirror.ts). Protect it as repository content. |
| `telemetry/otel.ndjson` | Rolling diagnostic output. Treat it as private even after sanitization. |

On desktop the [vault-key crate](../../src-tauri/vault-key/) uses the native key store
(including `desktop-vault.key.dpapi` on Windows), not `management-vault.key`.
`desktop-storage.json` holds portal storage; `desktop-instance.lock` and
`desktop-vault-key.lock` coordinate processes.

## Migrations

1. Leave existing SQL unchanged. Files `001` through `014` use the original style.
   Name new files `YYYYMMDDHHMMSS-<module>-<slug>.sql`.
2. Append the next contiguous version to [migrations.ts](../../src/server/core/persistence/migrations.ts).
   **Registration order wins**, not the filename timestamp. Update required tables and
   indexes, [upgrade tests](../../src/server/core/persistence/migrations.test.ts) and
   [the container allowlist](../../.containerignore).
3. [Startup](../../src/server/main.ts) backs up an older nonempty schema before workers
   start. Each migration runs in its own immediate transaction, including its optional
   backfill and `foreign_key_check`. SQLite `user_version` tracks progress. A newer
   database is refused; readiness requires the registered schema objects.

To roll back, stop the server and restore a compatible backup and its matching key.
Never decrement `user_version` or run an older build against upgraded data.
[ADR 0021](../adr/0021-each-module-owns-its-tables-and-migrations-are-timestamped.md)
proposes a filename/checksum ledger. There is no `schema_migrations` table today.
