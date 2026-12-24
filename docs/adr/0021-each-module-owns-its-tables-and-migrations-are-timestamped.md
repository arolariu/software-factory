---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0004"]
amended_by: ["0032", "0038"]
---

# Each module owns its tables and new migrations use timestamped names

Use forward-only SQL and one writer per data directory. Timestamped names reduce
collisions between branches. Automatic backup rotation is a **proposal**, not current
behavior. [ADR 0038](0038-one-schema-and-upgrades-from-v56.md) dropped the checksum ledger
proposed here. Follow [Change the schema](../architecture/database.md#change-the-schema)
when contributing.

## Context

Two branches originally chose `011`. The registry then held `001` through `014`,
followed by timestamped SQL. The [migration runner](../../src/server/core/persistence/migrations.ts)
applies explicit contiguous versions, not an alphabetical directory listing. SQLite
`user_version` records the last applied revision. The vault has its own lifecycle.

## Decision

### Existing constraints

1. The factory MUST retain [ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md)'s
   local SQLite database, separate vault and external key.
2. Each application migration MUST advance the version in its own immediate
   transaction, before readiness. A newer database MUST be refused.
3. New SQL files MUST use `YYYYMMDDHHMMSS-<module>-<slug>.sql` with a UTC timestamp.
   Register each at the next version; never edit or reorder a merged migration.

### Proposed ledger and recovery

4. Pending files SHOULD have unique names, using dots for nested owner modules.
   The existing registered prefix MUST keep its applied order, even when timestamps
   sort differently. A name collision is resolved before merge.
5. A future `schema_migrations` ledger would record name, SHA-256 of LF-normalized
   SQL, time and build in the migration transaction. Backfill the known prefix from
   `user_version`, keeping that value compatible with older builds.
6. A build MUST reject unknown, changed or missing files in an applied prefix.
7. A new migration MUST follow the entire applied prefix on both fresh and upgraded
   installations. A checksum check cannot safely infer order from filenames alone.
8. A transition to a ledger MUST be tested against existing databases, not just an
   empty directory. No historical filename needs to change.
9. Before an upgrade the factory MUST back up the existing application database
   and the vault if present. The proposal would verify both copies and rotate them,
   retaining three pairs by default. [Current backups](../architecture/data-model.md#files-and-backups)
   are not rotated automatically.
10. Backup or migration failure MUST prevent startup. Failure of an individual
    migration leaves the prior committed revision in place.
11. Rollback MUST restore a compatible backup and its key with the service stopped.
    Do not run down migrations or decrement the version.

### Proposed module ownership

Rule 12 is in force (see the 2026-12-24 amendment).

12. Each table MUST have one owner module. Other modules write through that module.
13. A migration SHOULD be confined to its owner's tables. Cross-module relationships
    SHOULD NOT cascade deletes across owners.
14. Application rows MUST refer to vault entries by reference, not by storing
    credentials or using cross-database foreign keys.
15. Prefer `STRICT` tables and explicit bounds, checks, foreign keys and uniqueness
    constraints. Match the owning schema's IDs, timestamps and value encodings.
16. Each owner SHOULD document retention and purge in bounded transactions outside
    the request path.
17. The original proposals for draft conversation expiry and audit rotation are
    distinct from implemented [run activity retention](../architecture/data-model.md#runs).

## Considered options

Serial filenames let independent branches claim the same number. A database per
module loses shared transaction boundaries. Down migrations cannot reliably recover
deleted data. Adding a migration framework would duplicate the existing runner.

## Consequences

Backups need local disk space; restoration requires the matching vault key. See [E1](../architecture/diagrams/e1-data-model.md) and the
[migration tests](../../src/server/core/persistence/migrations.test.ts).

## Amendments

- 2026-12-24, accepted with [ADR 0038](0038-one-schema-and-upgrades-from-v56.md): migrations 1 to 56 are replaced by
  schema files. This is the one exception to rule 3. The ledger of rules 5 to 8 is dropped, because a test
  compares the schemas instead.
- 2026-12-16: Proposed [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)
  places each module's table operations inside its slice, mostly in `store.ts`, `*-store.ts` or `store/`, while
  retaining the central migration runner in `src/server/core/persistence/migrations.ts`.
- 2026-12-24: Point 11 of [ADR 0032](0032-vertical-slice-architecture-across-shared-server-and-web.md)
  records the owner of each table in the slice's `fence.json`, and a test checks it.
