---
status: accepted
date: 2026-11-28
supersedes: []
superseded_by: []
amends: []
amended_by: ["0013", "0014", "0017", "0021", "0029", "0030", "0035", "0038"]
---

# Storage: embedded SQLite, with credentials in a separate encrypted file

Each instance keeps its state in SQLite files in one host-local data directory:

- **`factory.sqlite`** holds everything the factory knows.
- **`credentials.sqlite`** is an encrypted vault for provider grants.

The server opens both in-process with better-sqlite3 and is their only user. The key that opens the vault is kept outside both files.

**Why embedded SQLite.** An instance has one instance owner and one server process. That process is the only writer. What it needs is durable intent, receipts and snapshots that survive restarts, not a shared database. A database server would be one more thing to deploy, secure, back up and upgrade, and it couldn't ship inside a desktop install.

**Why a separate file for credentials.** Tokens never share a table, a backup or a blast radius with the rest of the data.

The decision covers:

- **Driver and settings.**
  - better-sqlite3, synchronous and in-process, with its bundled native binary.
  - The server refuses to start unless the database is in WAL mode, and foreign keys are always on.
- **Location.**
  - In the container, the data directory must be private to the server's user and on a host-local ext4, XFS, Btrfs or ZFS filesystem. The server checks this at start-up and refuses anything else, including network shares and memory-backed mounts.
  - On the desktop and under `npm start`, the same rule holds but nothing enforces it: the server checks only that the directory exists and is writable. The desktop supervisor uses a per-user data directory and only resolves its path. `npm start` defaults to a `data` directory beside `dist`. Keep both on a local disk, never on a network share.
  - The whole directory is mounted, because WAL keeps `-wal` and `-shm` files beside the database.
- **One writer.** An exclusive lock on `.factory-instance.sqlite` allows one running instance per data directory. A replacement starts only after the old instance has stopped.
- **Migrations.**
  - Migrations are numbered, forward-only SQL files: `001` to `010` today.
  - Each is applied in its own immediate transaction and tracked by `user_version`.
  - They run before the server reports ready.
  - An image refuses a database that is newer than the image itself.
- **Queries.**
  - Plain SQL through prepared statements, with no ORM or query builder.
  - Invariants live in the schema: foreign keys, `CHECK` constraints, and partial unique indexes. Examples are one current connection per user and repository, and one Sync in flight per connection generation.
  - Transactions are short and never span network I/O.
- **What's stored.**
  - Connections, snapshots, tasks (and, once built, runs), operations, effect receipts, observations and measured usage.
  - Never tokens or transcripts, and receipts never hold prompt text.
  - Plan text, feedback, instructions and review findings are protected application state, with bounded size.
- **The vault.**
  - Each grant is encrypted with AES-256-GCM under a fresh nonce.
  - Additional authenticated data ties each ciphertext to its row and its grant binding, so rows can't be swapped.
  - A marker detects a wrong key before anything is read.
  - The 32-byte key comes from Windows DPAPI in the desktop edition. On hosted instances, it comes from a private key file, `management-vault.key`, which is backed up separately from the databases. The legacy configured mode reads a mounted key instead.
  - A missing or mismatched key fails closed, and a new vault is never created over an existing one.
- **Backup and restore.**
  - The online backup API copies `factory.sqlite` while the instance runs.
  - Credential rotation spans both files. So a consistent backup of both means stopping the instance and copying the files as a pair.
  - The key is escrowed separately. Both files are restored from the same backup.

## Considered options

- **PostgreSQL, in a container or as a managed service.**
  - For: concurrent writers, replicas and richer types.
  - Against: another service to run and secure, and it doesn't fit a desktop install. An instance with a single requester needs none of what it adds.
  - Rejected for the PoC. SQL stays inside the persistence modules, so a later move is bounded.
- **Node's built-in `node:sqlite`.**
  - For: no native addon.
  - Against: it's still a release candidate in Node 24, while better-sqlite3 is mature and widely used.
  - Worth revisiting once it's stable.
- **An ORM or query builder.**
  - For: typed queries and generated migrations.
  - Against: another layer between the code and the invariants that matter here: partial unique indexes, guarded updates and short transactions.
  - Rejected.
- **One database with encrypted columns.**
  - For: simpler backups.
  - Against: tokens would share a file, a backup and an attack surface with everything else.
  - Rejected.

## Consequences

- **No horizontal scaling,** and no overlapping replicas during upgrades.
- **The synchronous driver blocks the event loop for the duration of a query.** Queries stay indexed and paginated, and transactions stay short.
- **Migrations only move forward.** Rolling back an image needs a compatible backup from before the upgrade.
- **Losing the vault key locks the instance.** The server refuses to start while the vault exists without its matching key, so reconnecting can't recover it. Recovery means restoring the escrowed key.
- **Runs add their tables through new migrations,** under the invariants in the [data model](../architecture/data-model.md#runs).

For current implementation details, see [migration order](../architecture/data-model.md#migrations),
[startup](../../src/server/main.ts), the [container image](../../Containerfile)
and [schema diagram](../architecture/diagrams/e1-data-model.md).

## Amendments

- 2026-12-14, implementation note: [the current registry](../../src/server/core/persistence/migrations.ts)
  keeps serial names through `014` and assigns explicit versions to later timestamped SQL.
  The ledger in ADR 0021 is still proposed. See the [actual retention and backup rules](../architecture/data-model.md)
  and [ADR 0029](0029-scheduled-jobs-on-the-artifact-branch.md) for job storage.
- 2026-12-22, implementation note: migration v56 drops `run_local_session_events`,
  the single-session task tables and `legacy_portal_claims`. Local session events are
  kept only in `run_activity_events`, under the retention in
  [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) rule 21. The legacy configured mode
  and its mounted key are gone
  ([ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)). Startup
  copies both databases before it migrates;
  [rolling back](../operations.md#upgrade-or-roll-back) means restoring that pair.

- 2026-12-24, accepted with [ADR 0038](0038-one-schema-and-upgrades-from-v56.md): a new database is created from
  the schema files, and migrations only upgrade databases from v56. The application database uses
  `synchronous = FULL`.

Proposed with Waves 2 and 3. They take effect when the ADRs they cite are accepted.

- 2026-11-29, proposed with [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md): The data directory also holds task workspaces, `<data>/workspaces/<run-id>/`: shallow clones that live as long as their factory-managed run, or 24 hours after it fails, and never hold a credential. They are working files, never backed up or restored, and the location rules above cover them.
- 2026-11-29, proposed with [ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md): `factory.sqlite` also stores each draft's conversation with its drafting session (`draft_messages`) as protected application state: bounded, never logged and never in events. This is the one exception to "never tokens or transcripts": runs still keep no transcript, and ADR 0021 deletes a draft's conversation 30 days after the draft is published or discarded.
- 2026-12-21, implementation note: [ADR 0037](0037-two-execution-runtimes.md) retires the proposal in ADR 0017. MCP secrets stay in the vault and are bound to the server and name. The owner can authorize [HTTPS tool discovery](../operations.md#customizations), not tool execution.
- 2026-11-29, proposed with [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md): Migrations are named `YYYYMMDDHHMMSS-<module>-<slug>.sql`, applied in name order after `001` to `010` and recorded in a `schema_migrations` ledger; `user_version` stays the number applied, and a build refuses a database whose applied migrations aren't a prefix of its own (`MIGRATION_UNKNOWN`). Before applying any, the factory copies both databases as a pair into `<data>/backups/`, before any worker starts, and keeps the last 3; a failure stops start-up with `BACKUP_FAILED` or `MIGRATION_FAILED`, and a rollback restores that pair under the previous build. Each table has one owner module that alone writes it, and the [data model reference](../architecture/data-model.md) sets each table's retention.
- 2026-11-29, following [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) (accepted): "requester" and "instance owner" in this record mean the owner.
- 2026-12-12, proposed with [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md): `factory.sqlite` also stores bounded, secret-redacted local Copilot SDK session console events (`run_local_session_events`, capped at 500 high-volume events per turn and 16,384 bytes per row) and redacted local error/output diagnostics on `run_local_turns` for Factory-managed runs. These rows are strictly host-local protected state—never logged to stdout, never synced to `software-factory-artifacts-*`, and automatically purged **30 days** after their run reaches a terminal state (`completed`, `rejected`, `stopped`, or `failed`).
- 2026-12-18, proposed with [ADR 0035](0035-work-item-brainstorms-use-a-private-message-board.md):
  Issues stores the owner's and peers' shared board posts, versions, votes and
  publication receipts locally as protected application state. This excludes
  private reasoning, raw SDK transcripts, credentials and prompt envelopes.
- 2026-12-20, proposed under [ADR 0035](0035-work-item-brainstorms-use-a-private-message-board.md):
  this protected state also includes private session names, recaps and
  per-round checkpoints. Recovery compares a context fingerprint rather
  than storing repository excerpts. Publication receipts outlive the discussion.
