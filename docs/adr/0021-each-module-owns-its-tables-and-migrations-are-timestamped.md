---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0004"]
amended_by: []
---

# Each module owns its tables, and migrations are timestamped

The factory keeps ADR 0004's storage: `factory.sqlite`, a separate encrypted vault in `credentials.sqlite`, one writer. Every table has one owner module, and only that module writes it. Migrations are SQL files named `YYYYMMDDHHMMSS-<module>-<slug>.sql`, applied in name order and recorded in a ledger, so parallel branches no longer fight over a number. They only move forward: the factory backs up both databases before applying any, refuses to start on a migration it doesn't know, and a rollback restores that backup under the previous build.

## Context

- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) (accepted): WAL, foreign keys on, one writer per data directory, invariants in the schema. Migrations are "numbered, forward-only SQL files", each in its own immediate transaction before the server reports ready, tracked by `user_version`; "an image refuses a database that is newer than the image itself". A consistent backup of both files means stopping the instance.
- `main`'s runner (`src/server/persistence/migrations.ts`) has no migrations table: a fixed list of versions 1 to 10, and `PRAGMA user_version` holding the last one applied; a higher value stops it with "The database requires a newer image." Its readiness check wants that version plus 28 named tables and 4 indexes. The vault creates its two tables on every open and has no `user_version`.
- PR #22 (`011-team-runs.sql`: 9 tables, a column on `management_settings`) and PR #23 (`011-capability-stores.sql`: 10 tables, 3 columns on `management_audit`) both claim version 11, so a database that ran one can't run the other; PR #23 proposes that the second to merge becomes 012. PR #22 also edited its 011 in place (R97). Neither is on `main`.
- Wave 2 proposes about 20 tables in six modules, migrations "named as ADR 0021 says", and leaves the retention of draft conversations here ([ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md)). Modules already add columns to each other's tables (`management_settings.team_runs`, `management_audit.object_type`).
- On 29 November 2026 the owner accepted timestamped names in place of serial numbers.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Storage

1. The factory MUST keep its state in SQLite: `factory.sqlite`, and a separate encrypted vault, `credentials.sqlite`, whose key stays outside both; WAL, foreign keys on, one writer process; invariants in the schema as foreign keys, `CHECK` constraints and partial unique indexes (ADR 0004). _[settled]_

### Migrations

2. Migrations MUST only move forward, each file in its own immediate transaction, before the server reports ready, and the factory MUST refuse a database newer than its build (ADR 0004). _[settled]_
3. Timestamped names MUST replace serial numbers for every new migration. _[default]_
4. A migration MUST be one file named `YYYYMMDDHHMMSS-<module>-<slug>.sql`: the UTC time it was written, its owner module's path under `src/server/` with `/` written as `.`, and a lower-case slug, for example `20261129120000-runs-run-events.sql`. Pending files MUST apply in name order; `main`'s `001` to `010` keep their names and sort first. _[proposed]_
5. The runner MUST record each applied file in a ledger table, `schema_migrations` (name, SHA-256 of the file with LF line endings, time, factory version), inside that file's transaction. On a database without a ledger it creates one and backfills `001` to `010` from `user_version`. It MUST keep `user_version` equal to the number of applied files, so builds from before the ledger still refuse a newer database. _[proposed]_
6. "Newer than its build" MUST mean that the applied files aren't a prefix of the build's sorted list, with the same names and hashes: an unknown file, a file changed after it ran, or a gap before an applied one. The factory then refuses to start with `MIGRATION_UNKNOWN`, naming the first mismatch. _[proposed]_
7. A new migration's name MUST sort after every migration on `main` when it merges; the pull request that merges second renames its file, as ADR 0000 rule 12 does for ADR numbers. A merged migration MUST NOT change. _[proposed]_
8. PR #22's and PR #23's `011` files MUST take timestamped names before they merge. A development database that applied either is recreated; there is no data migration. _[proposed]_

### Backup and rollback

9. Before it applies pending migrations to a database that holds data, the factory MUST copy `factory.sqlite` and `credentials.sqlite` with SQLite's online backup API into `<data>/backups/<UTC time>/`, before any worker starts so no rotation splits the pair, check that both copies open, and keep the last 3 pairs (tunable, at least 1). If the copy fails, it MUST refuse to start with `BACKUP_FAILED`. _[proposed]_
10. A file that fails MUST leave the database as the previous file left it, and the factory MUST refuse to start with `MIGRATION_FAILED`, naming the file and SQLite's error. _[proposed]_
11. Rollback MUST be the operator's procedure: stop the factory, restore the pair taken before the upgrade, start the previous build. The factory MUST NOT roll back by itself; there are no down migrations. _[proposed]_

### Ownership

12. Each table MUST have exactly one owner module, as the [data model reference](../architecture/data-model.md) lists after the overview's module table. Only the owner's code writes it, migrations included; other modules MUST write through the owner's port and SHOULD read through it. _[proposed]_
13. A migration MUST touch only its module's tables. A foreign key MAY point into another module's table, for integrity, but MUST NOT cascade across modules. _[proposed]_
14. Migrations cover `factory.sqlite` only. The vault's tables belong to `identity`, which creates them when it opens the vault; rows refer to vault entries by reference (`credential_ref`, `vault_ref`), never by foreign key ([ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) owns the vault's records). _[proposed]_

### Conventions and retention

15. New tables MUST follow `main`'s conventions, written down in the data model reference: opaque `TEXT` ids, UTC times as `INTEGER` milliseconds named `*_at`, JSON in `TEXT` under `json_valid`, booleans as `0` or `1` and enumerations as `TEXT`, each under a `CHECK`, bounded text, `STRICT` tables, user keys kept (ADR 0011). _[proposed]_
16. Each table's retention MUST be stated once, in the data model reference; a table without one keeps its rows. The owner module purges in short transactions, off the request path. _[proposed]_
17. Retention values: run events and change notices as [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) sets them; a draft's conversation goes 30 days after the draft is published or discarded, and a discarded draft goes with it; measured usage stays with its run; audit rows stay 1 year. Each value is tunable, never zero. _[proposed]_

## Considered options

- **Keep serial numbers, reserved in an index or a lock file.** Parallel branches take the same next number, as the two 011s did, and `user_version` can't record that both ran. Rejected.
- **Down migrations.** An `up` and a `down` per file. Down scripts are rarely tested and can't bring back dropped data; a restored backup is exact, and ADR 0004 is forward-only. Rejected.
- **A migration library from npm.** Another layer between the code and the invariants, as with the ORM ADR 0004 rejects; the runner is a few dozen lines on better-sqlite3. Rejected.
- **One database per module.** No foreign keys or one-transaction writes across modules (a run with its loadouts), and more files to back up as one set. Rejected.
- **Apply pending files out of order**, as some frameworks allow. A fresh and an upgraded database would run the same files in different orders. Rejected.
- **Timestamped files, a ledger, a backup before applying, one owner per table.** Chosen.

## Consequences

- **Good:** names never collide, each file names its owner module, and a failed or unwanted upgrade is undone by restoring a pair taken just before it. No build starts on a newer schema, whether it predates the ledger (`user_version`) or not (`MIGRATION_UNKNOWN`).
- **Cost:** a runner change: the ledger, its backfill, the prefix check and the backups replace the contiguous-version check, and readiness compares the ledger instead of fixed table lists. Disk for 3 pairs; a port call for each cross-module write (audit rows, Needs you items); now and then a rename for the pull request that merges second, and a recreated development database.
- **Risk:** a full disk stops an upgrade with `BACKUP_FAILED` (it fails closed). A table rebuild under foreign keys can cascade deletes; the data model reference gives the procedure, as an assumption a runner test confirms.
- **Follow-ups:**
  - Wave 3: the data model reference, E1, and ADR 0004's amendment entry. Wave 2 specs name migrations this way: the plugins spec's `20261129120000_plugins_and_loadouts.sql` becomes `20261129120000-customizations-plugins-and-loadouts.sql`.
  - Code, once accepted: the runner change, with the first timestamped migration; PR #22 and PR #23 rename their 011s.
  - Wave 4: ADR 0025 checks names, order, owner modules, unchanged files, and that a fresh and an upgraded database end with the same schema.

## References

- [ADR 0000](0000-record-decisions-as-adrs-and-diagrams-as-code.md) · [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [ADR 0024](0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)
- [Data model reference](../architecture/data-model.md) · [E1 · Data model](../architecture/diagrams/e1-data-model.md) · [S11 · Stop and recovery](../architecture/diagrams/s11-stop-and-recovery.md) · [Storage and container design](../superpowers/specs/2026-11-26-storage-and-container-design.md) · [Glossary](../../GLOSSARY.md)
- SQLite, checked 29 November 2026: [online backup API](https://www.sqlite.org/backup.html) · [better-sqlite3 API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md) (`db.backup()`)
