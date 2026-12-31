# Data model

One process holds the instance lock for one private, local data directory.
[`factory.sqlite`](../../src/server/core/persistence/open.ts) stores application state;
[`credentials.sqlite`](../../src/server/slices/identity/credentials.ts) stores encrypted values.
Both use SQLite in WAL mode. The databases are **not** interchangeable with the
repository's artifact branch. See [E1](diagrams/e1-data-model.md) for the core relationships.

The [database guide](database.md) lists every table, its owner and how long rows are
kept, and explains how to change the schema. This page explains how the data behaves.
Each table has one owner, the slice whose `fence.json` lists it. Use the owning module's
operations: `npm test` fails if other code writes the table, or starts to read it
([point 11 of ADR 0032](../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md)).

## Identity and connections

The vault contains `credential_entries`, `vault_marker` and, after the first
credential retirement, `credential_deletion_receipts`. It has its own lifecycle
independent of the application schema version.
AES-256-GCM binds each encrypted value to its reference and purpose. The marker checks
the key. Vault writes commit separately: on application failure delete the new reference;
retire the old one **after** commit ([grant replacement](../../src/server/slices/identity/module.ts)).

`portal_sessions` holds a hash of each session's ID, never the ID itself. A session
lasts 15 minutes before sign-in and 8 hours after it. In the desktop app a signed-in one
lasts until sign-out ([ADR 0039](../adr/0039-the-server-drives-the-desktop-app.md)): its
`expires_at` is the end of the year 9999. The owner has only one there. Signing in ends
any other and signing out ends them all. A session whose cookie is lost ends at the next
sign-in. Until then the owner counts as signed in. A revoked portal grant, a removed
GitHub App and a rebind end a session in both. Restoring a backup brings back the
sessions it holds. On the desktop they don't run out, so sign in or out afterwards to end
them.

`connector_profiles` keeps immutable versions under one profile ID; an update names
both that ID and its expected generation. `repo_connector_bindings` retains the exact
profile generation, grant, principal and native repository for each connection generation,
plus optional Azure Boards scope/defaults. Replacement does not overwrite that history.
Foreign keys do not cascade away historical authority. SQL alone creates no inferred
authorization: identity can backfill only proven public-device GitHub.com grants.

`identity_linked_flows` holds linked authorization intents. Each pins the original
owner/session, profile generation, App registration and purpose. Confirmation and grant
persistence share one application transaction. Device codes and checkpointed tokens
are vault values, never application columns. Superseded and terminal vault references
remain tracked until deletion succeeds; reconstruction retries cleanup. Poll reservations,
expiry and terminal receipt retention are bounded. The table deliberately has no
cascading session foreign key that could orphan its vault references on logout.
No route or page creates profiles, connector bindings or linked authorizations yet
([ADR 0033](../adr/0033-enterprise-repository-connectors.md)).

Classic Git keeps the host path and filesystem identity in the installation.
There is no repository token. A prepared operation records the intended Git
commit and old refs so a restart can confirm a completed write. For an issue
with images, the attachment batch is reserved, released or confirmed in the
same SQLite transactions as its local operation receipt.
`run_local_history` keeps the published records of these runs: a plan, owner decision or verdict is recorded in the
same transaction as its run change, keyed by run and immutable artifact path.

## Work-item brainstorming

[Boards](../../src/server/core/persistence/schema/issues.sql) belong to Issues and stay
on this installation. A board has 2–20 peers and an optional session name,
independent of the work-item title. A round pins its base version, guidance,
context digest, attempt, stage and correction count. A step belongs to one
round, stage and peer. A submitted step links to a committed post. Idea
verdicts are steps, not legacy version votes. The writer saves the recap
with the immutable version; only one version can exist per round.

Each board pins the owner, original
connection generation, provider, repository and Copilot account. Reconnecting
does not transfer access. Shared posts, immutable versions and votes are
application records, not SDK history. A board also lists the recent issues,
documentation or labels that could not be read. This is not owner input
and is refreshed when a discussion continues. A row for each peer records its
measured credits and gaps even when a turn was interrupted or its reply was
invalid. Approval requires the completed round's unanimous verdicts and
matching version under current guidance. Older ballots still refer to a
specific version and guidance. A request receipt binds the owner and request
ID to a fingerprint; each board has at most one publication record. It stays
reserved through preflight. GitHub marks it in flight immediately before the
create request; Classic Git does so in the transaction preparing the tracker
operation. A proven refusal permits a new approval, not an automatic retry.

On [recovery](diagrams/m3-brainstorm-states.md) an interrupted discussion pauses.
In-flight steps retain a usage gap. An explicit retry validates the reviewed
plan against the current sequence, context and attempt. Changed or unverifiable context
requires fresh verdicts. A round saved before checkpoints has an empty context
digest, which counts as unverifiable. No free-text post becomes a ballot on upgrade.
An undispatched reservation returns to ready; a dispatched, unconfirmed create
is uncertain. The [service](../../src/server/slices/issues/brainstorming/service.ts)
checks on startup and hourly, pruning at most 50 boards per transaction and
yielding between full batches. A failed sweep logs a safe error code and
retries on the next hourly tick. After 30 days from confirmation
it clears the seed, missing context, private title and display name, posts, votes, checkpoints,
recaps and versions, retaining the board
identity, roster and receipts. Archives and unresolved publications do not
expire. Protect backups separately: pruning the database does not edit them.

## Runs

- `one_active_run_per_issue` applies to an **owned** run on `(repo_id, work_item_key)`,
  excluding `stopping` and terminal states. Mirrored rows can coexist. Only one plan
  revision per run can have decision `approve`.
- `run_plan_revisions` and `run_review_rounds` hold plans and verdicts in the
  [v2 formats](run-engine.md#plan-and-review-documents).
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
| `attachments/` | Validated issue screenshots. References are pinned to the uploaded content. Unused uploads can remain in Git. |
| `work-items/<key>.json` and `runs/<run-id>.json` | Work-item provenance (64 KiB) and [run snapshots](../../src/server/slices/runs/snapshot-codec.ts) (512 KiB), including instructions, feedback and retry guidance. |
| `jobs/<job-id>/` | `job.yaml` holds the contract, `versions/v<N>.yaml` immutable instructions and `runs/<key>.yaml` [execution records](diagrams/s15-job-claims.md). SQLite holds a local projection and outstanding operations. `jobs/<run-id>/visual-evidence/` holds screenshots from factory-managed issue runs. |
| `workers/` | Reserved by both manifest versions. [Owner-verified sync](diagrams/s13-artifact-sync.md) can pass historical additions without reading or publishing their contents. |

The [schema reader](../../src/server/slices/artifacts/github/manifest-ops.ts) recognizes the
run schemas published by v53 and v54 by their complete JSON value, ignoring whitespace
and object key order but not array order. This exception is read-only. The
current validator checks both run and session modes. Every metadata write also brings the
manifest and schemas up to date. An idle branch in an older format
[gets one such write automatically](diagrams/s13-artifact-sync.md).
[Upgrade installations that share a branch together](../operations.md#upgrade-or-roll-back):
older builds report the newer schema as drift.

For [Classic Git](../operations.md#classic-git), the manifest holds a repository UUID and an owner
marker, a hash of that UUID and the owner's immutable GitHub identity. A rename keeps the tracker,
and another account cannot inherit it. The marker detects a mismatch; it does not prove who wrote
a record. A distinct [local format](../../src/shared/slices/artifacts/local-records.ts)
stores complete `work-items/`, `comments/`, `pull-requests/`, `local/counters.json`
and `local/branches/` receipts. Each bounded `runs/` checkpoint names the exact
`history/<run-id>/{plans,decisions,reviews}/` records and their digests. The
writer publishes a new checkpoint and its new records in one commit. Coalescing
outbox rows does not coalesce decisions or review attempts. The code and the
Markdown plan and review documents live on the run branch. The tracker keeps
structured copies of plans, decisions and verdicts.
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
that coalesces local metadata updates. On a changed head it checks the contents and
the linear history before it accepts a fast-forward and reconsiders pending writes.
A change under `jobs/` also needs the owner's verified signature on **every** new commit.
Known gap: a new installation does not recognize screenshots under
`jobs/<run-id>/visual-evidence/` and reports `FOREIGN_BRANCH_CONTENT`, even if the owner signed them.
A change to only the manifest, attachments, work items or run snapshots does
[not need one](../../src/server/slices/artifacts/github/provenance.ts), so anyone who can push
to the branch can add a valid record. A claim on a run that this installation owns always needs
the owner's signature. Anything else puts the branch in drift: inspect the diff before
acknowledging it. Do not force-push or use the branch as a database backup.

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
the request to an ownership epoch and the reviewed snapshot blob. The blob is optional only when
an API call stops a GitHub run.
`run_takeover_intents` preserves the pending handoff across a lost response.
The old installation checks ownership before further external writes. On GitHub, the
write goes ahead with a warning if the provider is unavailable, and without a check if the
branch is not ready; recorded drift or an unverified change holds it. Classic Git holds the write in both cases.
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

## Repository information branch

Information settings are local, never branch inputs. The factory default document starts
at the release settings. A missing override field inherits the current default, including
individual channel weights. An explicit null format list means automatic detection.
Overrides bind the connection ID and generation to a digest of host and immutable
provider repository ID, not a URL, author or display name. Disconnect retires them.

A change in effective formats or recipe assigns a new processing revision in the same
transaction as the settings save. Each new index receipt pins that revision **separately**
from the approved folder/format scope. A previous head is still known for guarded
rebuild, but changing back cannot readmit it. Query changes get a separate revision:
new searches use the new policy, previous grants expire immediately, and the warm
corpus and index stay usable. Neither kind of edit approves a folder. No edit fetches
assets, reads source blobs or writes Git.

`software-factory-information` has an independent root. The
[manifest](../../src/shared/slices/repository-information/manifest.ts) binds
the repository, ref and source commit to build time, Git author, parser,
chunking and policy versions, selection, counts and shard digests. Versions 4 and 5
record `selectionDigest`: SHA-256 of the UTF-8 JSON array of sorted lowercase
hex group digests. Each group digest is SHA-256 of the JSON pair
`[directory, format]`. This includes groups with no usable records. It does
not include a list of paths, a connection identifier or a consent revision.
`schema.json` describes the manifest and records. Each numbered JSON shard
represents one approved file with blob-relative UTF-8 ranges, compact parallel
term and frequency arrays, lexical length, and typed edges with source spans.
The index stores sanitized signatures, not method bodies or document passages.
File identities hash repository-relative paths; explicit anchor lookups stay
within the target file. Graph version 5 records containment, declarations,
explicit Markdown links and supported relative imports, never call targets.
Readers check those IDs and recompute the graph, inbound counts and profile
from the shards. Adoption reproduces the published records from source.

Version 5 adds one entry per record in the shard's `vectors` array, in record order,
with its evidence ID and canonical base64 little-endian float32 data. The
reader checks unique IDs, dimensions, finite values, unit norm and separate
passage and declaration vector counts. The manifest binds the model and
revision, tokenizer, input recipe, pooling, normalization, quantization and
asset digest. Matching dimensions alone do not permit reuse.
Neither the weights nor the tokenizer live in Git, the database or a repository
cache. The instance keeps approved files by SHA-256 under `packs/`, separate
from the installed server. A repository cannot select a model or its source.
Cancellation or model failure before publication leaves the previous Git
head intact but does not revert the locally confirmed selection.

Alongside the lexical recipe, ICU, chunker and graph versions, `packs` records
the selected formats in unique ID order. Each pins an adapter and version.
Syntax packs also pin the grammar ABI and separate grammar and rule SHA-256
digests. Profile format keys match those IDs, including zero-count formats.
Unknown IDs and incompatible pins prevent adoption and reuse.
ICU segments prose; words longer than 64 UTF-16 units
fall back to overlapping Unicode code-point bigrams. Lexical version 2 retains
exact declaration identifiers up to 256 Unicode code points. Only a spelling
present in the signature can exceed the 64-unit cap for aliases and prose.
These terms are not model tokens. The profile counts approved files by format, identifier styles, passages,
total and distinct terms, and letters by script in the weighted lexical terms
(including aliases). It contains no vocabulary list or source text.
During extraction the factory counts at most 262,144 pending references,
including structural links to selected paths. Removed or
unselected paths do not contribute structural links even on reuse.
It prunes links to skipped targets before counting publication bytes.
When any are pruned, versions 4 and 5 retain `prunedReferences`: counts
in approved inventory order for charging subsequent incremental builds.
Before publication and when reading versions 2–5, the factory checks that
`schema.json`, `manifest.json` and all record shards together occupy at most
64 MiB of UTF-8 text. The version 1 recognizer retains its original
shard-only byte limit.
Parts of a long Markdown section share its logical source ID but have
distinct evidence IDs bound to the blob and exact UTF-8 byte span.
Each section record's `digest` hashes the screened UTF-8 span after `trimEnd()`
with SHA-256. It preserves headings and internal line endings and changes
neither IDs nor offsets. This sensitive derived field is for copy grouping,
not a public identifier or telemetry.
Git supplies the information commit ID. Neither Git nor the manifest grants consent.

The [local scope](database.md#repository-information) holds one digest per approved
directory and format for this connection generation, repository, source ref and
policy. It covers future eligible files directly in the directory. A changed
selection gets a new revision, even if it restores an earlier set. The private scope
digest covers the binding, revision and ordered group digests, not the source tip.
Disabling a format through defaults or overrides removes its approvals across refs in
the save transaction. Re-enabling it never restores consent. A pre-v65 approval has
no format ID until reconfirmed, so narrowing also removes any such unclassified approvals.
Disconnecting clears the approvals. Neither a migrated v62 receipt nor a new
connection starts with any approved groups.

The owner’s confirmation replaces the scope and reserves an operation in one
transaction before staging. Failure or cancellation does not undo that choice.
A receipt deduplicates a request; a staging or sent receipt excludes another
writer but does not verify a head. Only the latest confirmed head on this binding
can be a known parent. Reusing its records also requires a matching scope digest,
the verified tree digest and a compatible snapshot. A query-only edit still invalidates
an undispatched review, but does not prevent confirmation of an already dispatched
write against its pinned processing revision. After failed narrowing, the previous head remains known
for an explicit clean rebuild but is out of date even if the source did not move.
A compatible version 4 or 5 head without current consent can be verified again
on a read-only connection. Locally verified version 1–3 heads allow only
a clean rebuild. Unknown layouts are never adopted or overwritten.
Reconciliation can settle an earlier generation’s write without transferring its trust or scope.

## Files and backups

| Location in the data directory | Handling |
|---|---|
| `factory.sqlite`, `credentials.sqlite` and their WAL files | Protect the whole directory. Stop the instance before taking a manual backup; restore both databases from the same point in time. |
| `management-vault.key` | Local and hosted vault key. Escrow separately. A database backup alone cannot decrypt credentials. |
| `backups/pre-migration-v<from>-to-v<to>-<timestamp>/` | Automatic SQLite backups before upgrading an existing schema. Includes the vault if present, never the key. No built-in three-backup rotation. |
| `.factory-instance.sqlite` | Instance lock, not application data. |
| `workspaces/<run-id>/` | Local Git workspace. Deleted when the run ends, or 24 hours after it needs attention. Not a source for restoring run state. |
| `repositories/<opaque-key>.git/` | Disposable GitHub default and optional information branch histories. Protect as source, exclude from backup and retire on disconnect. No working tree or stored token. See [ADR 0044](../adr/0044-github-repository-cache.md). |
| `agents-git/` | [Local agent Git history](../../src/server/slices/agents/git-mirror.ts). Protect it as repository content. |
| `telemetry/otel.ndjson` | Rolling diagnostic output. Treat it as private even after sanitization. |
| `telemetry/desktop.log` | The desktop app's own log. It says when and why the server stopped and, up to a limit, when a run or job ended. It holds no titles or tokens. |

On desktop the [vault-key crate](../../src-tauri/vault-key/) uses the native key store
(including `desktop-vault.key.dpapi` on Windows), not `management-vault.key`.
`desktop-storage.json` holds portal storage; `desktop-instance.lock` and
`desktop-vault-key.lock` coordinate processes. The window's size and place are in
`.window-state.json`, in the app's configuration folder. On macOS that's the data
directory too. On Linux [the app keeps the size itself](../../src-tauri/app/src/place.rs), as
`windowSize` in `desktop-settings.json`. On Windows and Linux the window's web view keeps its own files in the
data directory, among them the
[cookie that keeps the owner signed in](../operations.md#desktop).

`desktop-settings.json` holds the app's own settings, such as its notifications and
the zoom, and has a version of its own. The app keeps fields it doesn't know. If it
can't read the file or use what's in it, it works with the defaults, and the log says
why. Only starting at sign-in stays as the system has it. The owner's next change keeps
content it can't use beside the new file, as `desktop-settings.old.json`.

## Migrations

New databases are created from the [schema files](database.md#how-it-fits-together). Existing ones,
from **v56**, are upgraded by migrations. An older database is refused with
[`UPGRADE_TOO_OLD`](../operations.md#upgrade-or-roll-back) before anything changes.

[Startup](../../src/server/main.ts) backs up an older database before workers start. All pending
migrations run in one immediate transaction, and each step ends with `foreign_key_check`, so a
failed upgrade changes nothing and the previous version still opens the database.
`user_version` tracks progress. A newer database is refused with
[`DATABASE_TOO_NEW`](../operations.md#upgrade-or-roll-back), and readiness requires every
table, index, trigger and view of the schema.

To [change the schema](database.md#change-the-schema), edit the slice's schema file and add a
migration. Never decrement `user_version` or run an older build against upgraded data.
To [roll back](../operations.md#upgrade-or-roll-back), restore a compatible backup and its
matching key.

### Retired credentials

An upgrade queues obsolete credential references in the application database.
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
