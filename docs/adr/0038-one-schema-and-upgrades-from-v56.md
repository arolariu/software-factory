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
- **Follow-ups:** moving the lists out of JSON, and the triggers for confirmed writes and for published run data, are
  built (v58 and v59). Checking the JSON that stays ([ADR 0040](0040-stored-json-is-checked-before-it-gets-a-type.md)) and
  search are open. See the [amendment](#amendments) of 25 December 2026.

## Amendments

- 2026-12-25, when `docs/superpowers/` was retired: the design and plan behind this record are folded in here and stay in
  git history (see References). The Decision above does not change. The owner approved the design on 24 December 2026.
  The check of stored JSON is not built and has its own record, [ADR 0040](0040-stored-json-is-checked-before-it-gets-a-type.md).

  **Built.** Three of four pull requests are merged.
  - v57, [#186](https://github.com/arolariu/software-factory/pull/186): the schema files and the test that compares them
    with the migrations, `UPGRADE_TOO_OLD`, `STRICT` tables, the settings of rule 5, upkeep, the statement test and the
    `current_connections` view. Migrations 1 to 56 are gone. One v56 database, as SQL with synthetic rows in every table,
    is kept for upgrade tests and is never edited. The four tables that were sorted by `rowid` (`mcp_tool_listings`,
    `run_sessions`, `run_effects` and `run_local_turns`) got an explicit `seq` column. `repo_snapshots`, which no code used,
    and tool listings from the removed runner went.
  - v58, [#190](https://github.com/arolariu/software-factory/pull/190): the lists of runs moved to tables, with the
    generated columns and the triggers below.
  - v59, [#193](https://github.com/arolariu/software-factory/pull/193): the other lists moved to tables, job times became
    milliseconds, and the remaining triggers arrived. The [database guide](../architecture/database.md) lists the result.

  **Rules these pull requests settled.** They apply to every later schema change.
  - A list that the server filters on or changes in part is a table. Its order is an `ordinal` that starts at 1 and is part
    of the primary key, and a small child table is `WITHOUT ROWID`. JSON stays only for whole documents (rule 8). The
    other conventions, such as fixed choices and named columns in inserts, are in the guide, and tests check them.
  - Time is `INTEGER` milliseconds since 1970, in a column that ends in `_at`. The code supplies the value, and SQL never
    reads the clock, because tests control it. Job files and API responses keep ISO text.
  - A new constraint MUST NOT refuse what the server accepts today. A snapshot from another installation can name a
    missing piece or repeat a closed pull request, so a dependency of a run piece has no foreign key to its target. Plan
    validation still catches a missing piece in new plans. Converted job times have no range check, and Sync sources no
    list of names.
  - A value that can't be moved stops the upgrade. A value is copied out of JSON only if it has the expected JSON type,
    because a text column would turn the number 5 into `'5'`. A wrong type, a list that is no array or a job time that no
    clock can read changes nothing. The error `UPGRADE_BLOCKED` names the table, and the previous version keeps working.
  - All pending migrations run in one transaction, so a blocked upgrade changes nothing, even if an earlier step had
    worked. This replaces "its own transaction" in rule 2 of ADR 0021. Each step still ends with `foreign_key_check`.
  - An upgrade never gives a run a new snapshot version, so the factory doesn't publish every run again. The triggers for
    run data are created after the data is copied. Published snapshot schemas, artifact bytes and `run_local_history` bytes
    stay identical.
  - Rehearse a migration that moves data on a copy of the owner's database, as the guide says. Compare every run snapshot,
    run detail, job file and work-item file before and after. Print counts and digests, never content, and never copy the vault.
  - Each upgrade writes a pair of backups, and nothing deletes them. The rotation that ADR 0021 proposes is not built.

  **Triggers.** A trigger is only for a rule that must always hold.
  - Saved versions of agents, skills, plugins and MCP servers, and their files, can't be edited. This includes the
    new `agent_version_skills` and `agent_version_tools`.
  - A confirmed external write is final. An update that takes it out of `confirmed` is refused, so nothing sends it
    again. This covers seven ledgers: `run_effects`, `artifact_effects`, `job_draft_publish_effects`,
    `job_github_launch_effects`, `repository_issue_updates`, `issue_brainstorm_publications` and `local_git_operations`. A
    failed write can still be retried. A test finds a ledger that lacks the trigger. Deleting or replacing a row is not
    covered.
  - A change to run data that a snapshot contains raises `runs.snapshot_version` if this installation owns the run. About
    20 places in the code had to remember this, and forgetting one left other installations with stale data until the
    next change or restart. A new `observed_at` or `updated_at` alone doesn't count, because every poll of an agent would
    mark the run. A change to the `runs` row itself stays in the code, which raises the version in the same statement.
    Queueing the publication stays in the code too.

  **Left out, and why.**
  - Triggers that set `updated_at` use SQLite's clock, which tests can't control.
  - Triggers that decide what a run does next. The engine decides, where it can be read and tested.
  - Custom functions in the schema. Ordinary SQLite tools could no longer write to the file.
  - SQLite's binary JSON is slightly smaller, but unreadable in a database browser, and the server parses the text anyway.
  - Merging `run_activity` into `run_activity_events`: the first is the short timeline that snapshots publish, the second
    the full log that is pruned.
  - Merging the two installation IDs: job files on artifact branches contain one of them.
  - Fixing only what the audit found: quick, but the pile of migrations and most JSON stay. Replacing everything in one
    release: one very large change to the only copy of the owner's history. The owner chose to design the whole target
    and deliver it in steps that are each safe.

  **Details settled in v59.** The owner approved these calls with the design.
  - A job file with a time that no clock can read, such as the leap second `23:59:60Z`, is invalid (`JOB_INVALID_YAML`).
    The format accepted it before. Sync reports `JOB_INVALID_YAML` for it.
  - `publishClaimedBy: null` on a draft, a peer without `usageIncomplete` from an old discussion, and an empty list of
    Sync results are read back as absent, `false` and none. The factory never writes the first and the third.
  - A job time with another precision than milliseconds becomes milliseconds the next time its file is saved. The factory
    never writes one.
  - A tool listing from the removed runner is deleted. If it was the accepted one, the owner has to list and accept the
    tools again. The owner's database had none.

  **Open.**
  - Checking the JSON that stays: the fourth pull request, no schema change, not built.
  - Measure `synchronous = FULL` on activity events during a factory-managed turn. They are the most frequent writes, one
    statement each. If they block the server noticeably, save them in batches. Never lower the setting.
  - Full-text search over the whole activity of a run needs its own design and pull request after the four.
    `run_activity_events.seq` is already the stable number that SQLite's search index needs.

  The rules for it are the proposed [ADR 0040](0040-stored-json-is-checked-before-it-gets-a-type.md).

## References

- [Database guide](../architecture/database.md) · [Data model](../architecture/data-model.md) · [Upgrade or roll back](../operations.md#upgrade-or-roll-back)
- [SQLite data layer design](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-24-sqlite-data-layer-design.md), as of 25 December 2026
- [Plan for the remaining JSON columns](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/plans/2026-12-24-sqlite-remaining-json.md), as of 25 December 2026
- [Type consolidation design](https://github.com/arolariu/software-factory/blob/f3da50ef751043164c1b377038885d484baf1171/docs/superpowers/specs/2026-12-22-type-consolidation-design.md), as of 25 December 2026
