---
status: accepted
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
- **Runs add their tables through new migrations,** under the invariants in the [GitHub team runs design](../superpowers/specs/2026-11-28-github-team-runs-design.md#records-and-invariants).

For details, see the [storage and container design](../superpowers/specs/2026-11-26-storage-and-container-design.md#sqlite-schema), the [backend system design](../superpowers/specs/2026-11-26-backend-system-design.md#sqlite-and-runtime-lifecycle), the [container image](../superpowers/specs/2026-11-26-docker-image-design.md#deployment-contract) and the [diagrams](../architecture/software-factory/README.md).
