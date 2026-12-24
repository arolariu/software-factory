---
status: accepted
date: 2026-12-24
supersedes: []
superseded_by: []
amends: ["0004", "0021"]
amended_by: []
---

# One schema creates new databases, and upgrades start at v56

The current schema is a set of SQL files. A new database is created from them. Migrations only bring
an existing database, v56 or later, to the same result, and a test compares the two. SQLite enforces
types, references and immutable versions, and looks after its own free space and statistics.

## Context

- The schema existed only as the result of 56 migrations. Creating a database ran all of them, and nobody
  could read the current shape in one place.
- 30 of 83 tables did not enforce column types, no code used one of them, and eight indexes were
  unused or redundant.
- [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md) requires durable intent and receipts, but the
  application database ran with `synchronous = NORMAL`. A power cut could lose the last saved
  changes, including the record that an external write was about to start.
- [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) forbids editing or reordering a merged
  migration, and proposes a checksum ledger to detect drift.

## Decision

1. Each slice's tables, indexes, triggers and views MUST be defined in one file under
   `src/server/core/persistence/schema/`. A new database MUST be created from these files, not from migrations.
2. A schema change MUST update the schema file and add a migration. A test MUST show that an upgraded v56
   database and a new one have the same schema.
3. Migrations 1 to 56 are removed. The oldest version that can be upgraded is v56. An older database MUST be
   refused with `UPGRADE_TOO_OLD` before anything changes. A build of commit `a87f8565f`, the last one with v56, upgrades it first.
4. Every table MUST be `STRICT`. Order MUST come from a column, never from SQLite's `rowid`.
5. The application database MUST use `synchronous = FULL`. The vault keeps its own settings.
6. The server SHOULD keep statistics current and return free space in small steps. A failure of this upkeep
   MUST NOT stop it.
7. A store MUST prepare its statements once. Tests MUST check every statement against the schema, and reject
   whole reads of large tables and indexes that nothing uses.
8. JSON columns MUST have a reason in the [database guide](../architecture/database.md). A test MUST keep the guide complete.
9. There is no migration ledger. Comparing schemas finds the drift that the checksums of ADR 0021 were meant to find.

## Considered options

- **Keep adding migrations.** No upgrade limit, but the pile only grows and the schema stays unreadable.
- **One squashed first migration, then more on top.** Solves it once, and the pile starts again.
- **Schema files plus migrations, compared by a test.** Chosen. A change is written twice, and the test catches a mistake in either.
- **An ORM or migration framework.** Rejected in ADR 0004 and ADR 0021 for reasons that still hold.

## Consequences

- **Good:** the schema is readable, a new database takes about 13 ms instead of 400 ms, and wrong types can't be stored.
- **Cost:** a database older than v56 needs two steps. Each saved change takes about half a millisecond longer,
  and more on a slow disk.
- **Follow-ups:** the [design](../superpowers/specs/2026-12-24-sqlite-data-layer-design.md#delivery) moves lists out of JSON and adds
  triggers for confirmed writes and for published run data.

## References

- [Database guide](../architecture/database.md) · [Data model](../architecture/data-model.md) · [Upgrade or roll back](../operations.md#upgrade-or-roll-back)
