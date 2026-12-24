# Data model

One process holds the instance lock for one private, local data directory.
[`factory.sqlite`](../../src/server/core/persistence/open.ts) stores application state;
[`credentials.sqlite`](../../src/server/slices/identity/credentials.ts) stores encrypted values.
Both use SQLite in WAL mode. The databases are **not** interchangeable with the
repository's artifact branch. See [E1](diagrams/e1-data-model.md) for the core relationships.

## Application tables

The [migration registry](../../src/server/core/persistence/migrations.ts) (currently schema
**`v56`**) and registered SQL are the source of truth for columns, constraints and
indexes. Use the owning module's operations rather than writing another module's tables
directly.

| Responsibility | Tables in `factory.sqlite` |
|---|---|
| [Identity](../../src/server/slices/identity/) and sessions | `users`, `identities`, `portal_sessions`, `oauth_intents`, `delegated_grants`, `copilot_defaults` |
| Connection identity and access | `repositories`, `repo_connections`, `connection_access` |
| [Identity grant bindings](../../src/server/slices/identity/grant-bindings.ts) | `identity_grant_bindings` |
| [Linked authorization](../../src/server/slices/identity/linked-authorization.ts) | `identity_linked_flows` |
| [Pending vault cleanup](../../src/server/slices/identity/credentials.ts) | `identity_retired_credentials` |
| [Hosted connector profiles and authorization](../../src/server/slices/repo-connectors/profiles-store.ts) | `connector_profiles`, `repo_connector_bindings` |
| [Classic Git](../../src/server/slices/repo-connectors/local-git/) | `local_git_selections`, `local_git_bindings`, `local_git_operations` |
| [Settings](../../src/server/slices/settings/) and device flows | `management_owner`, `management_pairing`, `management_claims`, `management_pair_attempts`, `management_flows`, `management_flow_admission`, `management_settings`, `management_audit`, `factory_instance` |
| [Repository snapshots](../../src/server/slices/repositories/) and [issue edits](../../src/server/slices/issues/) | `repo_snapshots`, `repository_sources`, `repository_rows`, `repository_sync`, `repository_issue_updates` |
| [Private brainstorms](../../src/server/slices/issues/brainstorming/store.ts) | `issue_brainstorms`, `issue_brainstorm_posts`, `issue_brainstorm_rounds`, `issue_brainstorm_steps`, `issue_brainstorm_versions`, `issue_brainstorm_votes`, `issue_brainstorm_requests`, `issue_brainstorm_publications` |
| [Artifact storage and metadata sync](../../src/server/slices/artifacts/) | `artifact_branches`, `artifact_ownership_holds`, `artifact_effects`, `attachment_batches`, `work_item_metadata`, `synced_artifact_blobs`, `artifact_metadata_outbox` |
| [Runs](../../src/server/slices/runs/store/store.ts) | `run_defaults`, `runs`, `run_plan_revisions`, `run_pieces`, `run_sessions`, `run_review_rounds`, `run_conflict_stages`, `run_conflict_attempts`, `run_takeover_intents` |
| Commands, effects and observations | `run_requests`, `run_effects`, `run_activity`, `run_activity_events`, `run_cost_checkpoints` |
| Factory-managed execution | `run_workspaces`, `run_local_turns`, `run_local_history` |
| [Scheduled jobs](../../src/server/slices/jobs/store/store.ts) | `job_instance_meta`, `job_branch_sync`, `job_records`, `job_versions`, `job_runs`, `job_draft_publish_effects`, `job_github_launch_effects`, `job_pending_completions` |
| [Agent](../../src/server/slices/agents/), [skill](../../src/server/slices/skills/) and [plugin](../../src/server/slices/plugins/) stores | `agents`, `agent_versions`, `skills`, `skill_versions`, `skill_files`, `plugins`, `plugin_versions`, `plugin_files` |
| [MCP definitions](../../src/server/slices/mcp-servers/) | `mcp_servers`, `mcp_server_versions`, `mcp_server_secrets`, `mcp_tool_listings` |

The vault contains `credential_entries`, `vault_marker` and, after the first
credential retirement, `credential_deletion_receipts`. It has its own lifecycle
independent of the application schema version.
AES-256-GCM binds each encrypted value to its reference and purpose. The marker checks
the key. Vault writes commit separately: on application failure delete the new reference;
retire the old one **after** commit ([grant replacement](../../src/server/slices/identity/module.ts)).

`portal_sessions` holds a hash of each session's ID, never the ID itself. A session
lasts 15 minutes before sign-in and 8 hours after it. In the desktop app a signed-in one
lasts until sign-out ([ADR 0038](../adr/0038-the-server-drives-the-desktop-app.md)): its
`expires_at` is the end of the year 9999. The owner has only one there. Signing in ends
any other and signing out ends them all. A session whose cookie is lost ends at the next
sign-in. Until then the owner counts as signed in. A revoked portal grant, a removed
GitHub App and a rebind end a session in both. Restoring a backup brings back the
sessions it holds. On the desktop they don't run out, so sign in or out afterwards to end
them.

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

## Work-item brainstorming

[Migration 51](../../src/server/core/persistence/migrations/20261218200000-issues-brainstorms.sql)
adds Issues-owned, installation-local boards.
[Migration 52](../../src/server/core/persistence/migrations/20261218223046-issues-brainstorm-rosters.sql)
widens the roster to 2–20 peers and the peer numbers on posts and votes to
1–20. It preserves existing board IDs, versions, votes and receipts.
[Migration 53](../../src/server/core/persistence/migrations/20261220120000-issues-brainstorm-rounds.sql)
adds an optional session name independent of the work-item title, an owner
library index and round checkpoints. A round pins its base version, guidance,
context digest, attempt, stage and correction count. A step belongs to one
round, stage and peer. A submitted step links to a committed post. Idea
verdicts are steps, not legacy version votes. The writer saves the recap
with the immutable version; only one version can exist per round.

Each board pins the owner, original
connection generation, provider, repository and Copilot account. Reconnecting
does not transfer access. Shared posts, immutable versions and votes are
application records, not SDK history. The private seed JSON can also name
unverified recent issues, documentation or labels. These read statuses are not owner input
and are refreshed when a discussion continues. The roster records each peer's
measured credits and gaps even when a turn was interrupted or its reply was
invalid. Approval requires the completed round's unanimous verdicts and
matching version under current guidance. Older ballots still refer to a
specific version and guidance. A request receipt binds the owner and request
ID to a fingerprint; each board has at most one publication record. It stays
reserved through preflight. GitHub marks it in flight immediately before the
create request; Classic Git does so in the transaction preparing the tracker
operation. A proven refusal permits a new approval, not an automatic retry.

On [recovery](diagrams/m3-draft-states.md) an interrupted discussion pauses.
In-flight steps retain a usage gap. An explicit retry validates the reviewed
plan against the current sequence, context and attempt. Changed or unverifiable context
requires fresh verdicts. A round saved before checkpoints has an empty context
digest, which counts as unverifiable. No free-text post becomes a ballot on upgrade.
An undispatched reservation returns to ready; a dispatched, unconfirmed create
is uncertain. The [service](../../src/server/slices/issues/brainstorming/service.ts)
checks on startup and hourly, pruning at most 50 boards per transaction and
yielding between full batches. A failed sweep logs a safe error code and
retries on the next hourly tick. After 30 days from confirmation
it clears the seed, private title and display name, posts, votes, checkpoints,
recaps and versions, retaining the board
identity, roster and receipts. Archives and unresolved publications do not
expire. Protect backups separately: pruning the database does not edit them.

## Runs

- `one_active_run_per_issue` applies to an **owned** run on `(repo_id, work_item_key)`,
  excluding `stopping` and terminal states. Mirrored rows can coexist. Only one plan
  revision per run can have decision `approve`.
- `run_plan_revisions` and `run_review_rounds` hold plans and verdicts in the
  [v2 formats](../superpowers/specs/2026-11-29-run-engine-design.md#plan-and-review-documents).
  Startup [rewrites older ones](../../src/server/slices/runs/legacy-upgrade.ts)
  in one transaction per run. If a run fails, it stays unchanged, the log records
  `RUN_UPGRADE_FAILED` with its ID, and the next start tries again. Incomplete
  v2 plans, unreadable plans and documents that would become too large
  [stay as they are](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md#amendments).
  If such a plan is not v2, each start logs `RUN_PLAN_NOT_UPGRADED` with the run ID.
- `run_requests` records command receipts. Before a start receipt exists,
  [overlapping starts](../../src/server/slices/runs/commands/start.ts) share one
  admission only if the owner, request ID and fingerprint match. A refusal
  releases the pending ID without creating a receipt.
  [`run_effects`](../../src/server/slices/runs/store/run-effects.ts)
  deduplicates `(run_id, kind, subject)`. States are `reserved`, `in_flight`, `confirmed`,
  `uncertain` and `failed`. Abandoning an unresolved effect currently records `failed`
  with a problem code, not a separate `abandoned` state.
- `run_activity` holds lifecycle entries. `run_activity_events` adds normalized events
  with sequence, category, level, [runtime source](../../src/shared/slices/runs/constants.ts)
  (`engine`, `github_managed`, `factory_managed`) and optional source version for
  deduplication. Its sequence is not a gapless counter per run. The server notifies
  listeners after commit.
- The [engine](../../src/server/slices/runs/engine/engine.ts) prunes activity
  events at level 4 or higher for terminal runs last updated at least 30 days ago.
  This is not a general expiry policy for run history or cost checkpoints.

## Artifact branch

The branch name is `software-factory-artifacts-<owner-alias>`. It has its own root
commit and `manifest.json` ([manifest versions and paths](../../src/shared/slices/artifacts/manifest.ts)).
It has **repository visibility**, not vault privacy. It can contain:

| Namespace | Content |
|---|---|
| `attachments/` | Validated issue screenshots and run evidence. References are pinned to the uploaded content. Unused uploads can remain in Git. |
| `work-items/<key>.json` and `runs/<run-id>.json` | Work-item provenance (64 KiB) and [run snapshots](../../src/server/slices/runs/snapshot-codec.ts) (512 KiB), including instructions, feedback and retry guidance. |
| `jobs/<job-id>/` | `job.yaml` holds the contract, `versions/v<N>.yaml` immutable instructions and `runs/<key>.yaml` [execution records](diagrams/s15-job-claims.md). SQLite holds a local projection and outstanding operations. |
| `workers/` | Reserved by both manifest versions. [Owner-verified sync](diagrams/s13-artifact-sync.md) can pass historical additions without reading or publishing their contents. |

The [schema reader](../../src/server/slices/artifacts/github/manifest-ops.ts) recognizes the
run schemas published by v53 and v54 by their complete JSON value, ignoring whitespace
and object key order but not array order. This exception is read-only. The
current validator checks both run and session modes. Every metadata write also brings the
manifest and schemas up to date. An idle branch in an older format
[gets one such write automatically](diagrams/s13-artifact-sync.md).
[Upgrade installations that share a branch together](../operations.md#upgrade-or-roll-back):
older builds report the newer schema as drift.

For [Classic Git](../operations.md#classic-git), a distinct [local format](../../src/shared/slices/artifacts/local-records.ts)
stores complete `work-items/`, `comments/`, `pull-requests/`, `local/counters.json`
and `local/branches/` receipts. Each bounded `runs/` checkpoint names the exact
`history/<run-id>/{plans,decisions,reviews}/` records and their digests. The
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

### Sync and ownership

The [GitHub adapter](../../src/server/slices/artifacts/github/service.ts) serializes
writes against the expected branch head. [Metadata sync](../../src/server/slices/artifacts/metadata-sync/service.ts)
checks changes from other instances and drains an [outbox](../../src/server/slices/artifacts/metadata-sync/outbox-worker.ts)
that coalesces local metadata updates. On a changed head, verify provenance and
contents before accepting a fast-forward and reconsidering pending writes. A
verified owner fast-forward can advance local state. Unexpected changes can
put the branch in drift: inspect the diff before acknowledging it. Do not
force-push or use the branch as a database backup.

For [job creation](diagrams/s15-job-claims.md), a failed verification read
can return a provider error such as HTTP 429 with `X-Effect-State: uncertain`.
The status alone does not say whether the write happened. **Sync** checks the
original owner, connection, job and request ID. If the tab lost the request,
explicit Sync can find an uncertain definition write in `artifact_effects`.
The adapter requires affirmative push permission and verifies the remote
head and absence of the entire job directory under the repository lock.
A candidate commit must be reconciled, not released on a list miss.
Verified absence unblocks other jobs without submitting anything. If
another installation used the same slug for different content, the saved
job is visible but the original write still needs recovery.

Retrying a reserved write requires the original in-memory fingerprint and
timestamp. The [Jobs service](../../src/server/slices/jobs/crud.ts) checks
for an existing write before allocating a new timestamp, even if the clock
has not advanced. A retry uses the head checked by Sync. If the local
projection or Git compare-and-swap detects a different head, the owner must
sync again. Ordinary first submissions retain their normal conflict handling.

Manifest v2 adds work-item and run metadata to the v1 namespaces. The
[hydrator](../../src/server/slices/artifacts/metadata-sync/hydrator.ts) reads
changed blobs, processing work items before runs. Sibling `schema.json` files
describe the formats; a repository cannot override the [local schemas](../../src/shared/slices/artifacts/branch-metadata.ts)
or [size limits](../../src/shared/slices/artifacts/constants.ts).

A mirrored run is read-only. [Takeover](diagrams/s14-run-takeover.md) binds
the request to an ownership epoch and, for resume, the reviewed snapshot blob.
`run_takeover_intents` preserves the pending handoff across a lost response.
The old installation checks ownership before further external writes.
Jobs Sync can advance `last_factory_commit_sha` without reading runs or work
items. Before serializing any queued update, the outbox hydrates that head if it
differs from `last_hydrated_commit_sha`. Otherwise a stale local record would
overwrite a newer one. For a work item, the content comes from the branch and
the later update time is kept. The outbox checks the head again under the write lock.
A hydration changes local data only while its head is still the recorded one.
If the branch returns to an earlier head, that head is read again.
An unresolved ownership conflict keeps the prior watermark and the queued
update. `artifact_ownership_holds` records the connection and each disputed
run path, not the rejected payload. A verified fast-forward can change the
head without making the branch writable. Only verification of every held
path at that head clears the holds and advances the watermark in one
transaction. A verified takeover cancels the previous owner's update.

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
| `telemetry/desktop.log` | The desktop app's own log. It says when and why the server stopped and, up to a limit, when a run or job ended. It holds no titles or tokens. |

On desktop the [vault-key crate](../../src-tauri/vault-key/) uses the native key store
(including `desktop-vault.key.dpapi` on Windows), not `management-vault.key`.
`desktop-storage.json` holds portal storage; `desktop-instance.lock` and
`desktop-vault-key.lock` coordinate processes. The window's size and place are in
`.window-state.json`, in the app's configuration folder. On macOS that's the data
directory too. On Windows and Linux the window's web view keeps its own files in the
data directory, among them the
[cookie that keeps the owner signed in](../operations.md#desktop).

`desktop-settings.json` holds the app's own settings, such as its notifications and
the zoom, and has a version of its own. The app keeps fields it doesn't know. If it
can't read the file or use what's in it, it works with the defaults, and the log says
why. The next change keeps content it can't use beside the new file, as
`desktop-settings.old.json`.

## Migrations

[Version 54](../../src/server/core/persistence/migrations/20261221093000-core-two-runtimes.sql)
restricts execution to the [two supported runtimes](runtime-capability-matrix.md).
It clears an unsupported default without changing model selections. Every
session, including an inactive one, must match its parent run's runtime.
The upgrade rejects a mismatch even when both modes are supported, rather
than rewriting history or leaving a run that cannot be published.
Incompatible work or unresolved writes block the transaction, leaving the prior version intact.
Only a pending write can be reconciled and retried. Unsupported run or job
history requires the [previous build](../operations.md#upgrade-or-roll-back).

The migration removes tool listings only for the retired built-in server.
It keeps owner and plugin listings in place: the [MCP store](../../src/server/slices/mcp-servers/store.ts)
uses insertion order, not wall-clock time, to find the latest accepted tools
for the current target. The original source, schema and acceptance time survive.
Database triggers prevent inserting or editing historical listings. Explicit
server or plugin deletion still removes its history.

Only obsolete credential references are queued in the application database.
On every start, [Identity](../../src/server/slices/identity/credentials.ts)
checks for pending cleanup and surviving grant, authorization flow or MCP
secret references. Either requires an existing vault with a stored marker
matching the key. Before deleting anything, Identity checks each live entry
by ID without decrypting its contents. A different vault initialized with
the same key cannot substitute for missing entries. A completed authorization
flow's cleanup target may already have been deleted.

A missing or mismatched vault, a missing live entry or an unreadable key
stops startup without clearing the queue, creating a key or initializing a
marker. An application database with no references or pending cleanup can
still initialize a new vault.

For pending upgrade cleanup, Identity deletes the retired entries and records
the SHA-256 digest of each deleted reference in one vault transaction with
`synchronous = FULL`. A missing entry requires a matching deletion receipt.
If either proof is missing, the transaction rolls back and the application
queue remains intact. Only after the vault commit does Identity acknowledge
the references in the application database. If startup stops between commits,
the receipts let the next start finish without guessing whether a replacement
vault was empty or the deletion already succeeded.

[Version 55](../../src/server/core/persistence/migrations/20261222183300-artifacts-run-ownership-holds.sql)
adds durable ownership holds. A previous build could mark a head hydrated
despite a missing run blob. For connections with locally owned runs, the
upgrade clears only the hydration watermark, preserving the Git head, ETag
and outbox. The next poll or queued run write rechecks that head even if
GitHub reports no change. If an earlier build recorded drift on the verified
head without recording the disputed paths, Sync checks that head first.

[Version 56](../../src/server/core/persistence/migrations/20261222210000-core-retire-legacy-tasks-and-console-events.sql)
first checks for multi-PR writes. One that is `in_flight` or `uncertain` blocks
the upgrade before any change if this installation owns the run and the run is
unfinished, because this build cannot look up its outcome. The database then
stays at v55. Settle the write or stop the run with a v55 build, then retry.
Finished runs and mirrored copies do not block, since the old build no longer
picks them up either. Neither does a `reserved` write, which never started. An
installation that started below v55 has already committed the earlier steps, so
its old build needs a [pre-migration backup](../operations.md#upgrade-or-roll-back). Otherwise v56:

- deletes `run_effects` of the kinds `create_session`, `resume_session`,
  `create_issue`, `link_sub_issue` and `add_dependency`. The table constraint
  still lists them. Each owned run that had one gets a new snapshot version, so
  startup publishes it again without them;
- removes `taskId` from cached issues and saved edit results;
- gives a paused, discussing or archived brainstorm round without a checkpoint
  one with an empty context digest, and records its saved proposals as steps. It
  skips a round that already has a draft or that later guidance replaced;
- turns each `legacy_portal_claims` row into the portal identity it stood for.
  An existing portal identity keeps its user;
- drops the single-session task tables, `legacy_portal_claims` and
  `run_local_session_events`. Version 41 copied those console events to
  `run_activity_events`.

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
